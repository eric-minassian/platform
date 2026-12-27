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
import { absurd, Effect, Option, Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Mount, UiSchema } from 'effect/ui';
import { Html, HtmlSubscription } from 'effect/ui/html';
import { VirtualList, VirtualListScrollTo } from 'effect/ui/kit';
import { type ApiFailure, failureOf } from '#domain/errors';
import { type ListMoment, listDayFormat } from '#domain/format';
import { sourceOfStream } from '#domain/logs';
import { Here, logsHref } from '../../links.ts';
import { KeyedLine, ListLogs, TailLogs } from '../../queries/logs.ts';
import { WindowArgs } from '../../queries/window.ts';
import { ConsoleKey } from '../../shell/ConsoleKey.ts';
import { PHONE, phoneNow } from '../../shell/viewport.ts';
import { ErrorState } from '../../ui/ErrorState.ts';
import { NoMatches } from '../../ui/Filters.ts';
import { Icon } from '../../ui/Icon.ts';
import { EmptyState, Skeleton } from '../../ui/parts.ts';
import { BindVirtualList } from './BindVirtualList.ts';
import { factsOfLine, highlight, RowCells, RowHead, RowSkeletons, rowTime, StaleFlash } from './rows.ts';

/** A row's height: a line's, and a live row's, which has Requests' columns. */
const LINE_ROW = 24;
const LIVE_ROW = 32;
/** A phone's row before it's measured: the time over the message, which wraps. */
const PHONE_ROW = 52;
/** A day's row, over its lines. */
const DAY_ROW = 26;
/** The newest live rows, which light up as they arrive. */
const FRESH = 4;

/**
 * One line: built again only when it, the search, its day or the time format change. Its time stands
 * alone: a day's row above says an earlier day's (`entriesOf`), and a screen reader hears it before
 * the time.
 */
const lineRow = <M>(
  h: Html.H<M>,
  line: LogLine,
  q: string | undefined,
  time: (ts: string) => ListMoment,
  day: string | undefined,
  request: string | undefined,
) => {
  const level = line.level ?? 'info';
  const moment = time(line.ts);
  return h.div.class('contents').children(
    h.span
      .class('logs-time')
      .attr('title', moment.full)
      .children(day === undefined ? null : h.span.class('sr-only').children(`${day}, `), moment.time),
    h.span.class('log-level').attr('data-level', level).children(level),
    h.span.class('logs-source').children(sourceOfStream(line.stream)),
    h.span
      .class('log-message')
      .attr('data-level', level)
      .children(highlight(h, line.message, q)),
    // For a pointer: the open line's panel has the same way on, for the keys and a screen reader.
    request === undefined
      ? h.span
      : h.a
          .class('log-go')
          .attrs({ href: request, tabindex: '-1', 'aria-hidden': 'true', title: `Open its ${wholeOf(line)}` })
          // Its own click, not the row's.
          .on('click', () => undefined)
          .children(Icon(h, 'corner-down-right', 's')),
  );
};

const liveRow = <M>(h: Html.H<M>, line: LogLine, q: string | undefined, time: (ts: string) => ListMoment) =>
  RowCells(h, factsOfLine(line), time(line.ts), q);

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
  ClickedClear: {},
});

export const LogListEvents = UiSchema.TaggedEnum({
  /** A line to open (or the open line moved). */
  Opened: { line: KeyedLine },
  /** Nothing matched: every condition away. */
  Cleared: {},
});

export const LogList = Html.component({
  name: 'LogList',
  props: Schema.Struct({
    source: Source,
    /** The open line's key: marked, and kept in view as it changes. */
    open: Schema.NullOr(Schema.String),
    /** What the address keeps, for a line's way to its request. */
    here: Here,
    /** What was asked for, in words, for when nothing matches; empty for everything. */
    asked: Schema.String,
    /** Errors and warnings stand out: off when the lines are all one level. */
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
  restore: (model) => ({ ...model, scrollTo: null, phone: phoneNow() }),
}).make({
  init: () => ({ active: null, scrollTo: null, seq: 0, first: 0, phone: phoneNow() }),
  // While a line is open, ↑ and ↓ move it from anywhere but a field; a press the list
  // itself handled is already marked handled, so it doesn't move twice.
  subscriptions: ({ props }) => [
    HtmlSubscription.onMediaQuery(PHONE, (phone) => LogListMessage.ChangedPhone({ phone })),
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
      case 'ClickedClear':
        return $.emit(LogListEvents.Cleared());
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
    const { source, tinted, here, asked } = h.props;
    const utc = h.reads.prefs.utc;
    const live = source._tag === 'Live';
    const lines = linesOf(source, h.queries);
    const at = rowTime(utc);
    const entries = entriesOf(lines, listDayFormat(utc));
    // A phone's list scrolls with its page, under the bars, so no day is held over it.
    const held = model.phone ? undefined : dayAt(entries, model.first);
    const result: AsyncResult.AsyncResult<unknown, ApiFailure> = live ? h.queries.tail : h.queries.pages;
    const stale = AsyncResult.isSuccess(result) && result.waiting && !live;
    const q = source.q;
    const active = model.active ?? h.props.open;
    const listId = h.id('lines');
    const rowId = (key: string) => h.id('line', key);
    const pages = h.queries.pages;
    const more = !live && AsyncResult.isSuccess(pages) ? pages.value.more : undefined;
    const size = model.phone ? PHONE_ROW : live ? LIVE_ROW : LINE_ROW;
    const head = live
      ? RowHead(h, 'Request, run or line')
      : h.div
          .class('log-row logs-head')
          .attr('aria-hidden', 'true')
          .children(h.span('Time'), h.span('Level'), h.span('Source'), h.span('Message'), h.span);
    // None, held from the search before, says nothing of this one.
    if (AsyncResult.isInitial(result) || (stale && lines.length === 0))
      return h.div
        .class('logs-lines')
        .children(head, live ? RowSkeletons(h, 'Starting the tail') : lineSkeletons(h));
    if (lines.length === 0)
      return h.div.class('logs-lines').children(
        // A tail's first lines land under the columns; nothing else will.
        live && !AsyncResult.isFailure(result) ? head : [],
        h.div.class('logs-empty').children(
          AsyncResult.isFailure(result)
            ? ErrorState(h, {
                key: 'error:result',
                props: {
                  title: live ? 'Couldn’t start the tail' : 'Couldn’t load the lines',
                  inline: true,
                  failure: failureOf(result),
                },
              })
            : live
              ? EmptyState(h, {
                  icon: 'live',
                  title: asked === '' ? 'No lines yet' : `No lines match ${asked} yet`,
                  children: ['Lines show here as they arrive. A tail runs for up to 15 minutes.'],
                })
              : asked === ''
                ? EmptyState(h, { icon: 'logs', title: 'No lines in this range' })
                : NoMatches(h, {
                    title: `No lines match ${asked}`,
                    onClear: LogListMessage.ClickedClear(),
                  }),
        ),
      );
    return h.div
      .class('logs-lines')
      .attr('data-tinted', tinted ? '' : undefined)
      .children(
        StaleFlash(h, result, { noun: 'lines', utc }),
        head,
        VirtualList(h, {
          props: {
            itemSize: size,
            sizes: entries.map((e) => (e._tag === 'Day' ? DAY_ROW : size)),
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
          view: (virtualList) => {
            const box = h.div.class('log-viewport').attrs({
              role: 'listbox',
              'aria-label': h.props.label,
              'aria-busy': stale ? 'true' : undefined,
              'aria-activedescendant': active === null ? undefined : rowId(active),
              // Where focus comes back to as the open line's panel closes: the rows aren't stops.
              'data-item': active ?? undefined,
              tabindex: '0',
            });
            return (model.phone ? box : virtualList.viewport(box).onMount(BindVirtualList({})))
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
                // The day held at the top is drawn apart from the rows: a row that sticks would be
                // the list's anchor at the top, and it would place the view by the day's row, not
                // the lines in view.
                // Always there, hidden when every line is today's.
                h.div
                  .class('log-day log-day-held')
                  .attrs({ 'aria-hidden': 'true', hidden: held === undefined ? '' : undefined })
                  .onMount(PushHeldDay({}))
                  .children(held ?? ''),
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
                    const { line } = keyed;
                    return virtualList
                      .item({ element: h.div.key(keyed.key), index })
                      .id(rowId(keyed.key))
                      .class(live ? 'logs-row' : 'log-row')
                      .attrs({
                        role: 'option',
                        'aria-selected': keyed.key === h.props.open ? 'true' : 'false',
                        'data-active': keyed.key === active ? '' : undefined,
                        'data-level': line.level ?? 'info',
                        'data-fresh': live && index < FRESH ? '' : undefined,
                      })
                      .on('click', LogListMessage.ClickedLine({ key: keyed.key }))
                      .children(
                        live
                          ? h.lazy(liveRow, line, q, at)
                          : h.lazy(lineRow, line, q, at, day, requestHref(source.app, here, line)),
                      );
                  }),
                ),
                more !== undefined && more._tag !== 'End'
                  ? h.div.class('log-more').children(
                      more._tag === 'Failed'
                        ? ErrorState(h, {
                            key: 'error:more',
                            props: {
                              title: 'Couldn’t load older lines',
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
              );
          },
        }),
      );
  },
});

/** What a line is part of, in a word: jobs run in the worker, and pages in the browser. */
export const wholeOf = ({ stream, event }: LogLine): string =>
  stream === 'worker' || event?.t === 'job' ? 'run' : stream === 'browser' ? 'page view' : 'request';

/** The request, run or page view a line is part of, open in Requests. */
export const requestHref = (app: AppName, here: Here, line: LogLine): string | undefined =>
  line.trace === undefined
    ? undefined
    : logsHref(app, here, { view: 'traces', f: { trace: line.trace }, item: line.trace });

/** Lines on their way, in the lines' own columns. */
const lineSkeletons = <M>(h: Html.H<M>) =>
  h.div
    .class('log-rows')
    .attrs({ 'aria-busy': 'true', role: 'group', 'aria-label': 'Loading the lines' })
    .children(
      Array.from({ length: 24 }, (_, i) =>
        h.div
          .key(String(i))
          .class('log-row')
          .attr('data-loading', '')
          .children(
            Skeleton(h, 'logs-time h-2.5 w-20'),
            Skeleton(h, 'log-level h-2.5 w-7'),
            Skeleton(h, 'logs-source h-2.5 w-10'),
            Skeleton(h, 'h-2.5').style({ width: `${[62, 48, 74, 40, 56, 68, 35][i % 7]}%` }),
          ),
      ),
    );

/** The lines the list shows: a search's pages, or the tail (held still from where the reader paused). */
export const linesOf = (
  source: Source,
  queries: {
    readonly pages: AsyncResult.AsyncResult<{ readonly items: ReadonlyArray<KeyedLine> }, unknown>;
    readonly tail: AsyncResult.AsyncResult<{ readonly lines: ReadonlyArray<KeyedLine> }, unknown>;
  },
): ReadonlyArray<KeyedLine> => {
  // Held from an earlier read where a newer one failed.
  if (source._tag === 'Search') return Option.getOrUndefined(AsyncResult.value(queries.pages))?.items ?? [];
  const all = Option.getOrUndefined(AsyncResult.value(queries.tail))?.lines ?? [];
  if (source.pausedAt === null) return all;
  const from = all.findIndex((l) => l.key === source.pausedAt);
  return from < 0 ? all : all.slice(from);
};
