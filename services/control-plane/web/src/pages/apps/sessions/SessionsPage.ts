/**
 * Recent sessions in the window: where each entered and came from, how many
 * pages and how long, who (a signed-in user's hash), its errors and events,
 * and whether it was recorded. Filters narrow them to sessions with errors or
 * a replay, of one user, that saw a page, from a country or on a device; they
 * live in the URL. A row opens the session at its moment.
 */
import { SessionFilters, type SessionSummary } from '@ericminassian/platform-core';
import type { AppName } from '@ericminassian/platform-core/platform-api';
import { Effect, Schema, Stream } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, Head, Router, Subscription, UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { countryFlag, countryName, fmtSpan, sourceNote } from '#domain/analytics';
import { failureOf } from '#domain/errors';
import { fmtNum, listMomentFormat } from '#domain/format';
import { ValueText, valueLabel } from '../../../features/analytics/parts.ts';
import { type Here, hereOf, pageTitle, sessionHref, stageOf, timeOf } from '../../../links.ts';
import { GetBreakdown } from '../../../queries/analytics.ts';
import { stageMemory } from '../../../queries/remembered.ts';
import {
  hasSessionFilters,
  ListSessions,
  RememberReplays,
  SESSIONS_LIMIT,
} from '../../../queries/sessions.ts';
import { windowArgs } from '../../../queries/window.ts';
import { AppRoute } from '../../../routes.ts';
import { ConsoleKey } from '../../../shell/ConsoleKey.ts';
import { ErrorState } from '../../../ui/ErrorState.ts';
import { Icon } from '../../../ui/Icon.ts';
import { Moment } from '../../../ui/Moment.ts';
import { Page } from '../../../ui/Page.ts';
import { Button, EmptyLoading, EmptyState, PageHeader, Panel, SkeletonText } from '../../../ui/parts.ts';
import { Row, RowLink } from '../../../ui/rows.ts';
import { SelectField } from '../../../ui/SelectField.ts';

const SessionsRoute = AppRoute.subset(['Sessions']);

const DEVICES = ['desktop', 'mobile', 'tablet'] as const;

/** The value of a filter's "any" choice. */
const ANY = 'any';

const capitalized = (v: string) => (v ? v[0]!.toUpperCase() + v.slice(1) : v);

/** How many sessions the list holds: "12 sessions in this range", "One session matches". */
const countLine = (n: number, filtered: boolean): string => {
  const what = n === 1 ? 'One session' : `${fmtNum(n)} sessions`;
  return filtered ? `${what} ${n === 1 ? 'matches' : 'match'}` : `${what} in this range`;
};

/**
 * How many sessions the list showed last time, by stage and filters, so its next load draws as many
 * rows (up to a few screens': past those they're only work, and nothing is under the list).
 */
const listedMemory = stageMemory('sessions', Schema.Finite);
const listedKey = (route: typeof SessionsRoute.Type) =>
  [
    `${route.params.app}/${stageOf(route)}`,
    ...Object.entries(route.search.f ?? {})
      .filter(([, v]) => v !== undefined && v !== '' && v !== false)
      .map(([k, v]) => `${k}=${String(v)}`)
      .toSorted(),
  ].join('&');
const MOST_ROWS_LOADING = 40;

const RememberListed = Command.make(
  'RememberSessions',
  { args: { key: Schema.String, rows: Schema.Finite } },
  ({ key, rows }) => listedMemory.write(key, rows),
);

/** What the list says when it stopped at the limit. */
const limitLine = `The newest ${fmtNum(SESSIONS_LIMIT)} that match; narrow the range or filters for the rest.`;

/** The filters without what picks nothing, left out of the URL when none is left. */
const clean = (f: SessionFilters): SessionFilters | undefined => {
  const kept = Object.fromEntries(
    Object.entries(f).filter(([, v]) => v !== undefined && v !== '' && v !== false),
  );
  return Object.keys(kept).length > 0 ? kept : undefined;
};

// ---------------------------------------------------------------------------
// The user hash field: its own draft, started again from the URL's whenever that changes
// ---------------------------------------------------------------------------

const UserFieldMessage = UiSchema.TaggedEnum({ EditedDraft: { value: Schema.String }, Committed: {} });
const UserFieldEvents = UiSchema.TaggedEnum({ Changed: { user: Schema.NullOr(Schema.String) } });

const UserField = Html.component({
  name: 'SessionUserField',
  props: Schema.Struct({ user: Schema.NullOr(Schema.String) }),
  model: Schema.Struct({ draft: Schema.String }),
  message: UserFieldMessage,
  events: UserFieldEvents,
}).make({
  init: ($) => ({ draft: $.props.user ?? '' }),
  update: ($, message) => {
    if (message._tag === 'EditedDraft') return $.evolve({ draft: message.value });
    const next = $.model.draft.trim();
    const user = next === '' ? null : next;
    return user === $.props.user ? $.model : $.emit(UserFieldEvents.Changed({ user }));
  },
  view: (h, model) =>
    h.form
      .class('max-sm:basis-full')
      .on('submit', UserFieldMessage.Committed())
      .children(
        h.div.class('ctl-wrap w-56 max-sm:w-full').children(
          Icon(h, 'search', 's'),
          h.input
            .class('ctl mono session-user')
            .attrs({
              type: 'search',
              'aria-label': 'User hash',
              placeholder: 'User hash',
              autocomplete: 'off',
              spellcheck: 'false',
              'data-size': 's',
            })
            .value(model.draft)
            .on('input', ({ value }) => UserFieldMessage.EditedDraft({ value }))
            .on('blur', () => UserFieldMessage.Committed()),
        ),
      ),
});

// ---------------------------------------------------------------------------
// The page
// ---------------------------------------------------------------------------

const SessionsMessage = UiSchema.TaggedEnum({
  ChangedFilters: { f: SessionFilters },
  OpenedSession: { sid: Schema.String, at: Schema.Finite, replay: Schema.Boolean },
  ChangedSessions: {},
  ReadRemembered: { key: Schema.String, rows: Schema.NullOr(Schema.Finite) },
});

export const SessionsPage = Html.component({
  name: 'SessionsPage',
  props: Schema.Struct({ route: SessionsRoute }),
  model: Schema.Struct({
    /** How many rows this browser remembers the list showing (`key`: its stage and filters). */
    remembered: Schema.NullOr(Schema.Struct({ key: Schema.String, rows: Schema.Finite })),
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
        ...(hasSessionFilters(props.route.search.f) ? { f: props.route.search.f } : {}),
      }),
      onChange: () => SessionsMessage.ChangedSessions(),
    },
    // What the page and country filters offer: the values the window saw, busiest first (the
    // Analytics page's reads, with the same args).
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
}).make({
  // What the list showed last time, read before the first paint so its loading rows are as many.
  init: ({ props }) => {
    const key = listedKey(props.route);
    const rows = listedMemory.read(key);
    return { remembered: rows === null ? null : { key, rows } };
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
      ChangedFilters: (msg) =>
        $.run(
          Router.patchSearch(SessionsRoute, route, { f: clean(msg.f) }, { history: 'push' }).pipe(
            Command.asNoop,
          ),
        ),
      OpenedSession: (msg) => {
        const { search, params } = route;
        return $.run(
          Router.push(
            AppRoute,
            AppRoute.Session({
              params: { app: params.app, sid: msg.sid },
              search: {
                stage: search.stage,
                range: search.range,
                from: search.from,
                to: search.to,
                at: msg.at,
                replay: msg.replay,
              },
            }),
          ).pipe(Command.asNoop),
        );
      },
      ReadRemembered: ({ key, rows }) =>
        rows === null || $.model.remembered?.key === key ? $.model : $.evolve({ remembered: { key, rows } }),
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
    const app = route.params.app;
    const here = hereOf(route);
    const remembered = model.remembered?.key === listedKey(route) ? model.remembered.rows : null;
    const f: SessionFilters = route.search.f ?? {};
    const filtered = hasSessionFilters(f);
    const result = h.queries.sessions;
    const value = AsyncResult.isSuccess(result) ? result.value : undefined;
    const failure = failureOf(result);
    const set = (next: SessionFilters) => SessionsMessage.ChangedFilters({ f: next });
    const known = (r: typeof h.queries.pages) =>
      AsyncResult.isSuccess(r) ? r.value.rows.map((x) => x.value) : [];
    const pages = known(h.queries.pages);
    const countries = known(h.queries.countries);
    const choice = (
      key: 'page' | 'country' | 'device',
      label: string,
      any: string,
      options: ReadonlyArray<{ readonly value: string; readonly label: string; readonly mono?: boolean }>,
    ) =>
      SelectField(h, {
        key,
        props: {
          label,
          size: 's',
          value: f[key] ?? ANY,
          options: [{ value: ANY, label: any }, ...options],
        },
        onEmit: { Picked: ({ value: picked }) => set({ ...f, [key]: picked === ANY ? undefined : picked }) },
      });
    const toggle = (key: 'errors' | 'replay', label: string) =>
      h.label
        .key(key)
        .class('choice items-center pr-1')
        .children(
          h.input
            .class('toggle')
            .attrs({ type: 'checkbox', role: 'switch' })
            .checked(f[key] ?? false)
            .on('change', ({ checked }) => set({ ...f, [key]: checked || undefined })),
          label,
        );
    return Page(h, {
      children: [
        PageHeader(h, {
          title: 'Sessions',
          description: "Visits to the stage's pages. Open one for its timeline and replay.",
        }),
        h.div
          .class('session-filters')
          .attrs({ role: 'group', 'aria-label': 'Filters' })
          .children(
            toggle('errors', 'With errors'),
            toggle('replay', 'With replay'),
            choice(
              'page',
              'Page',
              'Any page',
              (f.page !== undefined && !pages.includes(f.page) ? [f.page, ...pages] : pages).map((p) => ({
                value: p,
                label: p,
                mono: true,
              })),
            ),
            choice(
              'country',
              'Country',
              'Any country',
              (f.country !== undefined && !countries.includes(f.country)
                ? [f.country, ...countries]
                : countries
              ).map((c) => ({ value: c, label: `${countryFlag(c)} ${countryName(c)}`.trim() })),
            ),
            choice(
              'device',
              'Device',
              'Any device',
              DEVICES.map((d) => ({ value: d, label: capitalized(d) })),
            ),
            UserField(h, {
              key: `user:${f.user ?? ''}`,
              props: { user: f.user ?? null },
              onEmit: { Changed: ({ user }) => set({ ...f, user: user ?? undefined }) },
            }),
            filtered
              ? Button(h, { size: 's', variant: 'link', icon: 'close' })
                  .on('click', set({}))
                  .children('Clear filters')
              : null,
          ),
        Panel(h, {
          title: 'Newest first',
          flush: true,
          dimmed: AsyncResult.isSuccess(result) && result.waiting,
          // Always a line (how many, or that there are more), so the table doesn't move when it arrives.
          description:
            failure !== undefined && value === undefined
              ? undefined
              : value === undefined
                ? // A list that stopped at the limit likely does again, as a stage's sessions over a
                  // range most often do: its line, which wraps on a phone, is there from the first
                  // paint. One that didn't last time has a count's one line.
                  remembered !== null && remembered < SESSIONS_LIMIT
                  ? '​'
                  : limitLine
                : value.sessions.length >= SESSIONS_LIMIT
                  ? limitLine
                  : countLine(value.sessions.length, filtered),
          children: [
            value !== undefined
              ? value.sessions.length === 0
                ? EmptyState(h, {
                    icon: 'play',
                    title: filtered ? 'No sessions match these filters' : 'No sessions in this range',
                    children: filtered
                      ? [Button(h, { size: 's' }).on('click', set({})).children('Clear filters')]
                      : [],
                  })
                : sessionsTable(h, value.sessions, { app, here, utc: h.reads.prefs.utc })
              : failure !== undefined
                ? ErrorState(h, {
                    key: 'error',
                    props: { title: "Couldn't load the sessions", failure: failure },
                  })
                : remembered === 0
                  ? EmptyLoading(h, { action: filtered })
                  : sessionsLoading(h, remembered ?? 12),
            // Always read from logs. It comes with the answer: held under the loading rows, it was pushed
            // down the page when they came in.
            value === undefined
              ? null
              : h.footer
                  .class('panel-footer t-small t-secondary')
                  .children(sourceNote('insights', value?.sampled)),
          ],
        }),
      ],
    });
  },
});

const sessionsTable = (
  h: Html.H<typeof SessionsMessage.Type>,
  sessions: ReadonlyArray<SessionSummary>,
  options: { readonly app: AppName; readonly here: Here; readonly utc: boolean },
) => {
  const { app, here, utc } = options;
  const when = listMomentFormat(utc, 'minute');
  const moments = new Map(sessions.map((s) => [s.sid, when(s.start)]));
  // Any row from an earlier day: the column is right-aligned, its times level with or without a date.
  const dated = [...moments.values()].some((m) => m.day !== undefined);
  return h.table
    .class('tbl sessions-table')
    .attr('aria-label', 'Sessions')
    .children(
      h.thead.children(
        h.tr.children(
          h.th.attr('data-numeric', dated ? '' : undefined).children('Started'),
          h.th.class('max-sm:w-full').children('Entry'),
          h.th.class('max-wide:hidden').attr('data-numeric', '').children('Pages'),
          h.th.class('max-sm:hidden').attr('data-numeric', '').children('Duration'),
          h.th.class('max-sm:hidden').children('Where'),
          h.th.class('max-sm:hidden').children('User'),
          h.th.attr('data-numeric', '').children('Errors'),
          h.th.class('max-wide:hidden').attr('data-numeric', '').children('Events'),
          h.th.attr('data-shrink', '').children('Replay'),
        ),
      ),
      h.tbody.children(
        sessions.map((s) => {
          const at = Date.parse(s.start);
          const open = SessionsMessage.OpenedSession({ sid: s.sid, at, replay: s.replay });
          const device = [s.dev && capitalized(s.dev), s.br, s.os].filter(Boolean).join(' · ');
          // The whole row opens the session; its time is the session's link, to open it in a new tab.
          const moment = moments.get(s.sid) ?? when(s.start);
          return Row(h, { open, label: `${moment.full}, ${s.entry}` })
            .key(s.sid)
            .children(
              h.td.attrs({ 'data-shrink': '', 'data-numeric': dated ? '' : undefined }).children(
                RowLink(h, sessionHref(app, here, s.sid, at, s.replay), { open })
                  .class('t-secondary tabular')
                  .attr('aria-label', moment.full)
                  .children(
                    h.span.class('max-sm:hidden').children(Moment(h, moment, s.start)),
                    // On a phone the time over an earlier day's date, as narrow as the column can be.
                    h.span
                      .class('flex flex-col sm:hidden')
                      .children(
                        h.span(moment.time),
                        moment.day === undefined ? null : h.span.class('t-small').children(moment.day),
                      ),
                  ),
              ),
              h.td.class('max-sm:max-w-0').children(
                h.span.class('flex min-w-0 flex-col').children(
                  h.span.class('mono max-w-64 truncate').children(s.entry),
                  // The second line holds its height when there's nothing to say, so every row is as tall.
                  h.span
                    .class('t-small t-secondary truncate')
                    .children(s.ref ?? (s.ch === undefined ? '​' : valueLabel('channel', s.ch))),
                ),
              ),
              h.td.class('max-wide:hidden').attr('data-numeric', '').children(fmtNum(s.pages)),
              h.td
                .class('max-sm:hidden whitespace-nowrap')
                .attr('data-numeric', '')
                .children(fmtSpan(s.durationMs)),
              h.td
                .class('max-sm:hidden')
                .children(
                  h.span
                    .class('flex min-w-0 flex-col')
                    .children(
                      s.country === undefined
                        ? h.span.class('t-secondary').children('Unknown')
                        : ValueText(h, 'country', s.country),
                      h.span.class('t-small t-secondary truncate').children(device === '' ? '​' : device),
                    ),
                ),
              h.td
                .class('max-sm:hidden')
                .children(
                  s.user === undefined
                    ? h.span.class('t-secondary').children('Anonymous')
                    : h.span.class('mono t-secondary').attr('title', s.user).children(s.user.slice(0, 10)),
                ),
              h.td
                .attr('data-numeric', '')
                .children(
                  s.errors > 0
                    ? h.span
                        .class('vital-value')
                        .children(h.span.class('tone-dot').attr('data-tone', 'bad'), fmtNum(s.errors))
                    : quietZero(h),
                ),
              h.td
                .class('max-wide:hidden')
                .attr('data-numeric', '')
                .children(s.events > 0 ? fmtNum(s.events) : quietZero(h)),
              h.td
                .attr('data-shrink', '')
                .children(
                  s.replay
                    ? h.span
                        .class('t-secondary inline-flex')
                        .attrs({ title: 'Recorded', role: 'img', 'aria-label': 'Recorded' })
                        .children(Icon(h, 'play'))
                    : null,
                ),
            );
        }),
      ),
    );
};

/**
 * A count of none, quiet, so the rows that have some stand out down a column: a dash, which a
 * grey 0 beside black figures doesn't read as.
 */
const quietZero = <M>(h: Html.H<M>) =>
  h.span
    .class('t-secondary')
    .attr('title', 'None')
    .children(h.span.attr('aria-hidden', 'true').children('—'), h.span.class('sr-only').children('0'));

/**
 * The list while it's read: its table, headings and all, with rows in the elements loaded ones draw
 * (shimmers for their words, a line under the entry and the place as theirs have), as many as it
 * showed last time.
 */
const sessionsLoading = <M>(h: Html.H<M>, rows: number) =>
  h.table
    .class('tbl sessions-table')
    .attrs({ 'aria-label': 'Sessions', 'aria-busy': 'true' })
    .children(
      h.thead.children(
        h.tr.children(
          h.th.children('Started'),
          h.th.class('max-sm:w-full').children('Entry'),
          h.th.class('max-wide:hidden').attr('data-numeric', '').children('Pages'),
          h.th.class('max-sm:hidden').attr('data-numeric', '').children('Duration'),
          h.th.class('max-sm:hidden').children('Where'),
          h.th.class('max-sm:hidden').children('User'),
          h.th.attr('data-numeric', '').children('Errors'),
          h.th.class('max-wide:hidden').attr('data-numeric', '').children('Events'),
          h.th.attr('data-shrink', '').children('Replay'),
        ),
      ),
      h.tbody.children(
        Array.from({ length: Math.min(rows, MOST_ROWS_LOADING) }, (_, i) =>
          h.tr
            .key(String(i))
            .children(
              h.td
                .attr('data-shrink', '')
                .children(
                  h.span.class('max-sm:hidden').children(SkeletonText(h, 'Dec 4, 10:30')),
                  h.span.class('flex flex-col sm:hidden').children(SkeletonText(h, '10:30')),
                ),
              h.td
                .class('max-sm:max-w-0')
                .children(
                  h.span
                    .class('flex min-w-0 flex-col')
                    .children(
                      h.span
                        .class('mono max-w-64 truncate')
                        .children(
                          SkeletonText(h, ['/pricing', '/docs/getting-started', '/', '/blog/launch'][i % 4]!),
                        ),
                      h.span.class('t-small t-secondary truncate').children(SkeletonText(h, 'google.com')),
                    ),
                ),
              h.td.class('max-wide:hidden').attr('data-numeric', '').children(SkeletonText(h, '3')),
              h.td
                .class('max-sm:hidden whitespace-nowrap')
                .attr('data-numeric', '')
                .children(SkeletonText(h, '2m 10s')),
              h.td
                .class('max-sm:hidden')
                .children(
                  h.span
                    .class('flex min-w-0 flex-col')
                    .children(
                      SkeletonText(h, 'United States'),
                      h.span
                        .class('t-small t-secondary truncate')
                        .children(SkeletonText(h, 'Desktop · Chrome')),
                    ),
                ),
              h.td.class('max-sm:hidden').children(SkeletonText(h, 'Anonymous')),
              h.td.attr('data-numeric', '').children(SkeletonText(h, '0')),
              h.td.class('max-wide:hidden').attr('data-numeric', '').children(SkeletonText(h, '12')),
              h.td
                .attr('data-shrink', '')
                .children(h.span.class('inline-flex invisible').children(Icon(h, 'play'))),
            ),
        ),
      ),
    );
