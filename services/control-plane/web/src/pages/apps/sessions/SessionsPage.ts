/**
 * The visits in the window, newest first: who, the pages they went through, what went wrong, and how
 * long it took, each row the way to its session. The bar's filters narrow them to visits with errors
 * or a replay, that saw a page, from a country or on a device, or of one user; they live in the
 * address and go along to the session, whose J and K step through the same list.
 */
import '../../../styles/sessions.css';
import { type AnalyticsFilters, SessionFilters, type SessionSummary } from '@ericminassian/platform-core';
import type { AppName } from '@ericminassian/platform-core/platform-api';
import { Effect, Schema, Stream } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, Component, Head, Router, Subscription, UiSchema, type View } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { countOf, countryName, fmtOffset, sourceNote } from '#domain/analytics';
import { failureOf } from '#domain/errors';
import { agoFormat, fmtCount, fmtNum, momentFormat, visitorName } from '#domain/format';
import { resolutionOf } from '#domain/view';
import { DEVICE_ICONS, valueLabel } from '../../../features/analytics/parts.ts';
import { troubleOf } from '../../../features/sessions/moments.ts';
import { type Here, hereOf, pageTitle, sessionHref, stageOf, timeOf } from '../../../links.ts';
import { AnalyticsLive, filtersArg, GetAnalyticsSummary, GetBreakdown } from '../../../queries/analytics.ts';
import { stageMemory } from '../../../queries/remembered.ts';
import {
  hasSessionFilters,
  ListSessions,
  sessionsAsked,
  RememberReplays,
  SESSIONS_LIMIT,
} from '../../../queries/sessions.ts';
import { windowArgs } from '../../../queries/window.ts';
import { AppRoute } from '../../../routes.ts';
import { ConsoleKey } from '../../../shell/ConsoleKey.ts';
import { ErrorState } from '../../../ui/ErrorState.ts';
import { ClearFilters, FilterChip, FilterToggle } from '../../../ui/Filters.ts';
import { Icon } from '../../../ui/Icon.ts';
import { MenuButton } from '../../../ui/MenuButton.ts';
import { Page } from '../../../ui/Page.ts';
import { EmptyState, SkeletonText, Status } from '../../../ui/parts.ts';
import { ShowMore } from '../../../ui/ShowMore.ts';
import { Subbar } from '../../../ui/Subbar.ts';

const SessionsRoute = AppRoute.subset(['Sessions']);
type SessionsRoute = typeof SessionsRoute.Type;

/** The value of a filter's "Any" choice. */
const ANY = '';

/** Rows drawn at first, and by each press of "Show 50 more". */
const PAGE_ROWS = 50;

/** The filters in force, in one order, without what picks nothing; undefined when none is left. */
const clean = (f: SessionFilters | undefined): SessionFilters | undefined =>
  hasSessionFilters(f)
    ? Object.fromEntries(
        Object.entries(f)
          .filter(([, v]) => v !== undefined && v !== '' && v !== false)
          .toSorted(([a], [b]) => a.localeCompare(b)),
      )
    : undefined;

/**
 * The filters as Traffic has them, where it can count what they leave: a visit has one country and one
 * device. It knows nothing of a visit's errors, replay or user; undefined with one of those.
 */
const countable = (f: SessionFilters | undefined): AnalyticsFilters | undefined => {
  const { country, device, ...rest } = f ?? {};
  if (hasSessionFilters(rest)) return undefined;
  return [
    ...(country === undefined ? [] : [{ dim: 'country' as const, value: country }]),
    ...(device === undefined ? [] : [{ dim: 'device' as const, value: device }]),
  ];
};

/**
 * How many sessions the list showed last time, by stage and filters, so its next load draws as many
 * rows (up to a few screens': past those they're only work, and nothing is under the list).
 */
const listedMemory = stageMemory('sessions', Schema.Finite);
const listedKey = (route: SessionsRoute) =>
  [
    `${route.params.app}/${stageOf(route)}`,
    ...Object.entries(clean(route.search.f) ?? {}).map(([k, v]) => `${k}=${String(v)}`),
  ].join('&');
const MOST_ROWS_LOADING = 30;

const RememberListed = Command.make(
  'RememberSessions',
  { args: { key: Schema.String, rows: Schema.Finite } },
  ({ key, rows }) => listedMemory.write(key, rows),
);

const SessionsMessage = UiSchema.TaggedEnum({
  ChangedFilters: { f: Schema.UndefinedOr(SessionFilters) },
  ClickedMore: { key: Schema.String },
  ChangedSessions: {},
  ReadRemembered: { key: Schema.String, rows: Schema.NullOr(Schema.Finite) },
});
type SessionsMessage = typeof SessionsMessage.Type;

export const SessionsPage = Html.component({
  name: 'SessionsPage',
  props: Schema.Struct({ route: SessionsRoute }),
  model: Schema.Struct({
    /** How many rows this browser remembers the list showing (`key`: its stage and filters). */
    remembered: Schema.NullOr(Schema.Struct({ key: Schema.String, rows: Schema.Finite })),
    /** How many rows are drawn of the list `key` names; another starts at the first few. */
    shown: Schema.Struct({ key: Schema.String, rows: Schema.Finite }),
  }),
  message: SessionsMessage,
  reads: { prefs: ConsoleKey },
  queries: {
    sessions: {
      query: ListSessions,
      args: ({ props, reads }) => ({
        app: props.route.params.app,
        stage: stageOf(props.route),
        window: windowArgs(timeOf(props.route), reads.prefs.refreshMs),
        f: clean(props.route.search.f),
      }),
      onChange: () => SessionsMessage.ChangedSessions(),
    },
    // How many there were in all, for a list that stops at the newest hundred: the count Traffic has.
    summary: {
      query: GetAnalyticsSummary,
      args: ({ props, reads }) => {
        const f = countable(clean(props.route.search.f));
        return f === undefined
          ? undefined
          : {
              app: props.route.params.app,
              stage: stageOf(props.route),
              window: windowArgs(timeOf(props.route), reads.prefs.refreshMs),
              res: resolutionOf(timeOf(props.route)),
              ...filtersArg(f),
            };
      },
    },
    // What the page and country filters offer: the values the window saw, busiest first (Traffic's
    // reads, with the same args).
    pages: {
      query: GetBreakdown,
      args: ({ props, reads }) => ({
        app: props.route.params.app,
        stage: stageOf(props.route),
        window: windowArgs(timeOf(props.route), reads.prefs.refreshMs),
        by: 'page' as const,
      }),
    },
    countries: {
      query: GetBreakdown,
      args: ({ props, reads }) => ({
        app: props.route.params.app,
        stage: stageOf(props.route),
        window: windowArgs(timeOf(props.route), reads.prefs.refreshMs),
        by: 'country' as const,
      }),
    },
  },
})
  .make({
    // What the list showed last time, read before the first paint so its loading rows are as many.
    init: ({ props }) => {
      const key = listedKey(props.route);
      const rows = listedMemory.read(key);
      return { remembered: rows === null ? null : { key, rows }, shown: { key, rows: PAGE_ROWS } };
    },
    subscriptions: ({ props }) => [
      Subscription.make('remembered', listedKey(props.route), (key) =>
        Stream.fromEffect(
          Effect.sync(() => SessionsMessage.ReadRemembered({ key, rows: listedMemory.read(key) })),
        ),
      ),
    ],
    update: ($, message) => {
      const route = $.props.route;
      return SessionsMessage.match(message, {
        ChangedFilters: ({ f }) =>
          $.run(
            Router.patchSearch(SessionsRoute, route, { f: clean(f) }, { history: 'replace' }).pipe(
              Command.asNoop,
            ),
          ),
        ClickedMore: ({ key }) =>
          $.evolve({
            shown: (was) => ({ key, rows: (was.key === key ? was.rows : PAGE_ROWS) + PAGE_ROWS }),
          }),
        ReadRemembered: ({ key, rows }) =>
          rows === null || $.model.remembered?.key === key
            ? $.model
            : $.evolve({ remembered: { key, rows } }),
        // How many rows the list showed, and which sessions have a replay, so opening one, here or in
        // another tab, loads in its shape.
        ChangedSessions: () => {
          const result = $.queries.sessions;
          if (!AsyncResult.isSuccess(result) || result.waiting) return $.model;
          const key = listedKey(route);
          const rows = result.value.sessions.length;
          const sids = result.value.sessions.filter((s) => s.replay).map((s) => s.sid);
          const replays = RememberReplays.make({ app: route.params.app, stage: stageOf(route), sids }).pipe(
            Command.asNoop,
          );
          const was = $.model.remembered;
          const next =
            was?.key === key && was.rows === rows
              ? $
              : $.evolve({ remembered: { key, rows } }).run(
                  RememberListed.make({ key, rows }).pipe(Command.asNoop),
                );
          return sids.length === 0 ? next : next.run(replays);
        },
      });
    },
    head: ({ props }) => [Head.title(pageTitle('Sessions', props.route))],
    view: (h, model) => {
      const { route } = h.props;
      const { app } = route.params;
      const here = hereOf(route);
      const key = listedKey(route);
      const f = clean(route.search.f);
      const result = h.queries.sessions;
      const answer = AsyncResult.isSuccess(result) ? result.value : undefined;
      const window = windowArgs(timeOf(route), h.reads.prefs.refreshMs);
      // None, held from the filters or the window before, says nothing of these.
      const value =
        answer?.sessions.length === 0 && answer.asked !== sessionsAsked({ window, f }) ? undefined : answer;
      const failure = failureOf(result);
      const set = (next: SessionFilters | undefined) => SessionsMessage.ChangedFilters({ f: next });
      const known = (r: typeof h.queries.pages) =>
        AsyncResult.isSuccess(r) ? r.value.rows.map((row) => row.value).filter((v) => v !== '') : [];
      /** A menu of what a filter can be, the one in force among them though the window saw none of it. */
      const pick = (
        by: 'page' | 'country' | 'device',
        name: string,
        values: ReadonlyArray<string>,
        labelOf: (value: string) => string,
      ) => {
        const on = f?.[by];
        return MenuButton(h, {
          key: by,
          props: {
            look: 'filter',
            text: name,
            label: on === undefined ? name : `${name}: ${labelOf(on)}`,
            heading: name,
            ...(on === undefined ? {} : { chosen: { text: labelOf(on), mono: by === 'page' } }),
            entries: [
              { value: ANY, label: 'Any', selected: on === undefined },
              ...(on === undefined || values.includes(on) ? values : [on, ...values]).map((each) => ({
                value: each,
                label: labelOf(each),
                selected: each === on,
              })),
            ],
          },
          onEmit: {
            Picked: ({ value: picked }) => set({ ...f, [by]: picked === ANY ? undefined : picked }),
          },
        });
      };
      const rows = value?.sessions;
      const total = AsyncResult.isSuccess(h.queries.summary)
        ? h.queries.summary.value.totals.sessions
        : undefined;
      return Page(h, {
        title: 'Sessions',
        bleed: true,
        subbar: Subbar(h, {
          label: 'Filters',
          filters: [
            FilterToggle(h, {
              label: 'With errors',
              icon: 'bug',
              on: f?.errors === true,
              onPress: set({ ...f, errors: f?.errors === true ? undefined : true }),
            }).key('errors'),
            FilterToggle(h, {
              label: 'With replay',
              icon: 'circle-play',
              on: f?.replay === true,
              onPress: set({ ...f, replay: f?.replay === true ? undefined : true }),
            }).key('replay'),
            pick('page', 'Page', known(h.queries.pages), (path) => path),
            pick('country', 'Country', known(h.queries.countries), countryName),
            pick('device', 'Device', Object.keys(DEVICE_ICONS), (device) => valueLabel('device', device)),
            f?.user === undefined
              ? null
              : FilterChip(h, {
                  field: 'User',
                  value: f.user.slice(0, 8),
                  mono: true,
                  onRemove: set({ ...f, user: undefined }),
                }).key('user'),
            f === undefined || rows?.length === 0
              ? null
              : ClearFilters(h, set(undefined), { quiet: true }).key('clear'),
          ],
          end:
            rows === undefined
              ? undefined
              : h.span
                  .class('ses-count tabular')
                  .attr('title', sourceNote('insights', value?.sampled))
                  .children(countWords(rows.length, total)),
        }),
        children: [
          rows !== undefined
            ? rows.length === 0
              ? nothing(h, f, set(undefined))
              : sessionsList(h, rows, {
                  app,
                  here,
                  f,
                  utc: h.reads.prefs.utc,
                  waiting: AsyncResult.isSuccess(result) && result.waiting,
                  shown: model.shown.key === key ? model.shown.rows : PAGE_ROWS,
                  sampled: value?.sampled,
                  onMore: SessionsMessage.ClickedMore({ key }),
                })
            : failure !== undefined
              ? h.div
                  .key('failed')
                  .class('ses-none')
                  .children(
                    ErrorState(h, {
                      key: 'error',
                      props: { title: 'Couldn’t load the sessions', inline: true, failure },
                    }),
                  )
              : sessionsLoading(h, model.remembered?.key === key ? model.remembered.rows : undefined),
        ],
      });
    },
  })
  .pipe(Component.provide(AnalyticsLive));

/**
 * How many the filters leave: all the list found, or past the most one read lists, Traffic's count of them.
 */
const countWords = (listed: number, total: number | undefined): string =>
  listed < SESSIONS_LIMIT
    ? countOf(listed, 'session', 'sessions')
    : total !== undefined && total > listed
      ? `${fmtCount(total)} sessions`
      : `The newest ${fmtNum(listed)} sessions`;

/**
 * Nothing to list, in the words of its filters: "No tablet sessions from Germany with errors on /settings".
 */
const nothing = (h: Html.H<SessionsMessage>, f: SessionFilters | undefined, onClear: SessionsMessage) => {
  const words = [
    'No ',
    f?.replay === true ? 'recorded ' : '',
    f?.device === undefined ? '' : `${f.device} `,
    'sessions',
    f?.user === undefined ? '' : ' of this user',
    f?.country === undefined ? '' : ` from ${countryName(f.country)}`,
    f?.errors === true ? ' with errors' : '',
    f?.page === undefined ? '' : ' on ',
  ].join('');
  return h.div
    .key('none')
    .class('ses-none')
    .children(
      EmptyState(h, {
        icon: 'circle-play',
        title:
          f?.page === undefined
            ? `${words} in this range`
            : [words, h.span.class('mono').children(f.page), ' in this range'],
        ...(f === undefined ? {} : { action: [ClearFilters(h, onClear, { quiet: false })] }),
      }),
    );
};

const HEADS = [
  'Visitor',
  'Journey',
  'Problems',
  'Events',
  'Country',
  'Device',
  'Duration',
  'Started',
] as const;

const frame = <M, C extends View.Children<M, unknown>>(h: Html.H<M>, rows: C) =>
  h.div
    .key('list')
    .class('ses-list')
    .children(
      h.div
        .class('ses-heads')
        .attr('aria-hidden', 'true')
        .children(HEADS.map((head) => h.span.key(head).attr('data-cell', head.toLowerCase()).children(head))),
      rows,
    );

const sessionsList = (
  h: Html.H<SessionsMessage>,
  sessions: ReadonlyArray<SessionSummary>,
  options: {
    readonly app: AppName;
    readonly here: Here;
    readonly f: SessionFilters | undefined;
    readonly utc: boolean;
    readonly waiting: boolean;
    readonly shown: number;
    readonly sampled: number | undefined;
    readonly onMore: SessionsMessage;
  },
) => {
  const { app, here, f, shown } = options;
  const ago = agoFormat(options.utc);
  const full = momentFormat(options.utc);
  const drawn = sessions.slice(0, shown);
  const rest = sessions.length - drawn.length;
  return frame(h, [
    h.ol
      .key('rows')
      .id(h.id('list'))
      .class('ses-rows')
      .attrs({ 'aria-label': 'Sessions, newest first', 'data-waiting': options.waiting ? '' : undefined })
      .children(
        drawn.map((s) =>
          h.li.key(s.sid).children(
            h.a
              .class('ses-row')
              .attr('href', sessionHref(app, here, s.sid, Date.parse(s.start), s.replay, f))
              .children(sessionRow(h, s, ago(s.start), full(s.start))),
          ),
        ),
      ),
    ShowMore(h, {
      list: h.id('list'),
      count: drawn.length,
      more: { _tag: rest > 0 ? 'Available' : 'End' },
      noun: 'more sessions',
      text: `Show ${Math.min(rest, PAGE_ROWS)} more`,
      onMore: options.onMore,
    }).key('more'),
    // Said once they're all drawn: more of them are a narrower range or filter away.
    rest > 0 || sessions.length < SESSIONS_LIMIT
      ? null
      : h.p
          .key('newest')
          .class('ses-note')
          .children(
            `These are the newest ${fmtNum(sessions.length)}. Narrow the range or the filters for others.`,
          ),
    options.sampled === undefined || options.sampled >= 1
      ? null
      : h.p.key('sampled').class('ses-note').children(sourceNote('insights', options.sampled)),
  ]);
};

/**
 * A visit's cells. A screen reader hears the row as its link's words, so a bare figure has its unit there.
 */
const sessionRow = (h: Html.H<SessionsMessage>, s: SessionSummary, started: string, full: string) => {
  const pages = s.path === undefined || s.path.length === 0 ? [s.entry] : s.path;
  const trouble = troubleOf(s.errors, 0);
  const device = s.br ?? (s.dev === undefined ? undefined : valueLabel('device', s.dev));
  const cell = (name: Lowercase<(typeof HEADS)[number]>) => h.span.attr('data-cell', name);
  return [
    cell('visitor').children(
      h.span.class('ses-who').attr('title', s.user).children(visitorName(s.sid, s.user)),
      s.replay
        ? h.span
            .class('ses-recorded')
            .attr('title', 'Recorded')
            .children(Icon(h, 'circle-play', 's'), h.span.class('sr-only').children('recorded'))
        : null,
    ),
    cell('journey')
      .attr('title', pages.join(' → '))
      .children(
        pages.flatMap((path, i) =>
          i === 0 ? [path] : [h.span.key(String(i)).class('ses-arrow').children(' → '), path],
        ),
      ),
    cell('problems').children(trouble === undefined ? null : Status(h, 'bad', trouble)),
    cell('events').children(fmtNum(s.events), h.span.class('sr-only').children(' events')),
    cell('country').children(
      s.country === undefined
        ? null
        : [
            h.span.class('ses-country').children(countryName(s.country)),
            h.span
              .class('ses-country-code')
              .attrs({ 'aria-hidden': 'true', title: countryName(s.country) })
              .children(s.country),
          ],
    ),
    cell('device').children(
      device === undefined
        ? null
        : [Icon(h, DEVICE_ICONS[s.dev ?? ''] ?? 'monitor', 's'), h.span.children(device)],
    ),
    cell('duration').children(fmtOffset(s.durationMs)),
    cell('started').attr('title', full).children(started),
  ];
};

const LOADING_JOURNEYS = [
  '/ → /search → /items/:id',
  '/items/:id',
  '/search → /items/:id → /search',
  '/ → /sources',
] as const;

/** The list while it's read: its header, and as many rows as it showed last time. */
const sessionsLoading = (h: Html.H<SessionsMessage>, rows: number | undefined) =>
  frame(h, [
    h.ol
      .key('rows')
      .class('ses-rows')
      .attrs({ 'aria-label': 'Sessions', 'aria-busy': 'true' })
      .children(
        Array.from({ length: Math.min(Math.max(rows ?? MOST_ROWS_LOADING, 1), MOST_ROWS_LOADING) }, (_, i) =>
          h.li.key(String(i)).children(
            h.div.class('ses-row').children(
              (
                [
                  ['visitor', 'Visitor 8c1f'],
                  ['journey', LOADING_JOURNEYS[i % LOADING_JOURNEYS.length] ?? ''],
                  ['problems', ''],
                  ['events', '12'],
                  ['country', 'Germany'],
                  ['device', 'Chrome'],
                  ['duration', '4:12'],
                  ['started', '12m ago'],
                ] as const
              ).map(([name, words]) =>
                h.span
                  .key(name)
                  .attr('data-cell', name)
                  .children(words === '' ? null : SkeletonText(h, words)),
              ),
            ),
          ),
        ),
      ),
  ]);
