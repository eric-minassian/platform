/**
 * Every event the app tracks, and those the platform captures by itself: how many over the range,
 * against the period before, by how many people, and its trend. An event opens its own page.
 */
import type { EventsResponse } from '@ericminassian/platform-core';
import { Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, Router, UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { resMs } from '#domain/analytics';
import { failureOf } from '#domain/errors';
import { fmtCount, fmtNum } from '#domain/format';
import { mergeBuckets } from '../../charts/axis.ts';
import { settled, Sparkline, SPARKLINE_POINTS } from '../../charts/Sparkline.ts';
import { eventsHref, hereOf, stageOf, timeOf } from '../../links.ts';
import { GetEventUsers, ListEvents } from '../../queries/events.ts';
import { AppRoute } from '../../routes.ts';
import { ConsoleKey } from '../../shell/ConsoleKey.ts';
import { UnreadCell } from '../../ui/ErrorState.ts';
import { ClearFilters, FilterField, NoMatches } from '../../ui/Filters.ts';
import { awaited } from '../../ui/held.ts';
import { HelpTip } from '../../ui/HelpTip.ts';
import { IndexTable, IndexTools } from '../../ui/IndexTable.ts';
import { PageBody } from '../../ui/Page.ts';
import { Delta, EmptyState, previousPeriod, SkeletonText, WithCode } from '../../ui/parts.ts';
import { Sort, sortedBy, sortOf, sortParam } from '../../ui/table.ts';
import { eventsArgs, eventSource } from './parts.ts';

const EventsRoute = AppRoute.subset(['Events']);

const EventListMessage = UiSchema.TaggedEnum({
  ChangedText: { text: Schema.String },
  Sorted: { sort: Schema.NullOr(Sort) },
  ClearedFilters: {},
});

interface EventRow {
  readonly name: string;
  readonly count: number;
  readonly previous: number;
  readonly declared: boolean;
  readonly users: number | undefined;
  readonly trend: ReadonlyArray<number | null>;
}

/** The busiest first, each with its trend: about a sparkline's points, of buckets that are over. */
const rowsOf = (
  data: EventsResponse,
  users: ReadonlyMap<string, number> | undefined,
): ReadonlyArray<EventRow> => {
  const ranked = data.events.toSorted((a, b) => b.count - a.count);
  const merged = mergeBuckets(
    {
      timestamps: data.series.map((bucket) => Date.parse(bucket.t)),
      stepMs: resMs(data.res),
      values: ranked.map((event) => data.series.map((bucket) => bucket.counts[event.name] ?? 0)),
    },
    SPARKLINE_POINTS,
  );
  const now = Date.parse(data.to);
  return ranked.map((event, i) => ({
    ...event,
    users: users === undefined ? undefined : (users.get(event.name) ?? 0),
    trend: settled(merged.values[i] ?? [], merged.timestamps, merged.stepMs, now),
  }));
};

const valueOf = (row: EventRow, key: string): string | number => {
  switch (key) {
    case 'count':
      return row.count;
    case 'change':
      return row.previous === 0
        ? row.count === 0
          ? 0
          : Number.POSITIVE_INFINITY
        : (row.count - row.previous) / row.previous;
    case 'users':
      return row.users ?? -1;
    default:
      return row.name;
  }
};

export const EventList = Html.component({
  name: 'EventList',
  props: Schema.Struct({ route: EventsRoute }),
  model: Schema.Null,
  message: EventListMessage,
  reads: { prefs: ConsoleKey },
  queries: {
    events: { query: ListEvents, args: ({ props, reads }) => eventsArgs(props.route, reads.prefs.refreshMs) },
    // The counts come from rollups, which don't know who: read apart, when asked.
    users: {
      query: GetEventUsers,
      args: ({ props, reads, queries }) => {
        if (!AsyncResult.isSuccess(queries.events) || queries.events.value.events.length === 0)
          return undefined;
        const { app, stage, window } = eventsArgs(props.route, reads.prefs.refreshMs);
        return { app, stage, window: { ...window, live: 0 as const } };
      },
    },
  },
}).make({
  init: () => null,
  update: ($, message) => {
    const patch = (search: Partial<typeof EventsRoute.Type.search>) =>
      $.run(
        Router.patchSearch(EventsRoute, $.props.route, search, { history: 'replace' }).pipe(Command.asNoop),
      );
    return EventListMessage.match(message, {
      ChangedText: ({ text }) => patch({ q: text === '' ? undefined : text }),
      Sorted: ({ sort }) => patch({ sort: sortParam(sort) }),
      ClearedFilters: () => patch({ q: undefined }),
    });
  },
  view: (h) => {
    const { route } = h.props;
    const app = route.params.app;
    const stage = stageOf(route);
    const here = hereOf(route);
    const q = route.search.q ?? '';
    const text = q.trim().toLowerCase();
    const result = h.queries.events;
    const { users } = h.queries;
    const people = AsyncResult.isSuccess(users)
      ? new Map(users.value.rows.map((row) => [row.name, row.users]))
      : undefined;
    const all = AsyncResult.isSuccess(result) ? rowsOf(result.value, people) : undefined;
    const by = sortOf(route.search.sort);
    const matching = all?.filter((row) =>
      `${row.name} ${eventSource(row) ?? ''}`.toLowerCase().includes(text),
    );
    const none = all !== undefined && all.length === 0;
    const against = previousPeriod(timeOf(route));
    const peopleOf = (row: EventRow) =>
      row.users !== undefined
        ? fmtNum(row.users)
        : AsyncResult.isFailure(users)
          ? UnreadCell(h, 'Couldn’t load who did them')
          : SkeletonText(h, '1.2K');
    const change = (row: EventRow) =>
      Delta(h, { now: row.count, before: row.previous, better: 'none', against });
    return PageBody(h, {
      children: [
        none
          ? null
          : IndexTools(h, {
              children: [
                FilterField(h, {
                  value: q,
                  label: 'Filter events',
                  onInput: (value) => EventListMessage.ChangedText({ text: value }),
                }),
                text !== '' && matching !== undefined && matching.length > 0
                  ? ClearFilters(h, EventListMessage.ClearedFilters())
                  : null,
              ],
              end: [
                HelpTip(h, {
                  key: 'help',
                  props: {
                    label: 'About events',
                    text: 'Tracked with track() in the app’s code, or captured by the browser SDK. Users are signed-in people, and the sessions of visitors who weren’t.',
                  },
                }),
              ],
            }),
        IndexTable<typeof EventListMessage.Type, EventRow>(h, {
          label: 'Events',
          noun: 'the events',
          held: `events:${app}/${stage}`,
          rows: matching === undefined ? undefined : by === null ? matching : sortedBy(matching, by, valueOf),
          failure: failureOf(result),
          filling: awaited(users),
          waiting: AsyncResult.isSuccess(result) && result.waiting,
          id: (row) => row.name,
          name: {
            label: 'Event',
            sort: 'text',
            mono: true,
            least: 258,
            href: (row) => eventsHref(app, here, { event: row.name }),
            text: (row) => row.name,
            beside: (row) => {
              const source = eventSource(row);
              return source === undefined ? null : h.span.class('ev-source').children(source);
            },
          },
          columns: [
            {
              key: 'count',
              label: 'Events',
              end: true,
              sort: 'number',
              width: 88,
              cell: (row) =>
                h.span
                  .attr('title', row.count >= 1000 ? fmtCount(row.count) : undefined)
                  .children(fmtNum(row.count)),
              card: 'end',
            },
            {
              key: 'change',
              label: 'Change',
              end: true,
              sort: 'number',
              width: 96,
              title: `vs ${against}`,
              cell: change,
            },
            {
              key: 'users',
              label: 'Users',
              end: true,
              sort: 'number',
              width: 88,
              yields: 2,
              cell: peopleOf,
            },
            {
              key: 'trend',
              label: 'Trend',
              width: 148,
              yields: 1,
              cell: (row) => Sparkline(h, row.trend, { width: 120, height: 24, color: 'var(--data-strong)' }),
            },
          ],
          lines: (row) => [change(row), h.span.children(peopleOf(row), ' users')],
          sort: { by, on: (sort) => EventListMessage.Sorted({ sort }) },
          empty: none
            ? EmptyState(h, {
                icon: 'mouse-pointer-click',
                title: 'No events in this range',
                children: WithCode(h, 'Track them with `track()` from `@ericminassian/platform/client`.'),
              })
            : NoMatches(h, {
                title: `No events match “${q.trim()}”`,
                onClear: EventListMessage.ClearedFilters(),
              }),
        }),
      ],
    });
  },
});
