/**
 * Recent sessions in the window: where each entered and came from, how many
 * pages and how long, who (a signed-in user's hash), its errors and events,
 * and whether it was recorded. Filters narrow them to sessions with errors or
 * a replay, of one user, that saw a page, from a country or on a device; they
 * live in the URL. A row opens the session at its moment.
 */
import { SessionFilters, type SessionSummary } from '@ericminassian/platform-core';
import type { AppName } from '@ericminassian/platform-core/platform-api';
import { Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, Head, Router, UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { countryFlag, countryName, fmtSpan, sourceNote } from '#domain/analytics';
import { failureMessage, failureOf } from '#domain/errors';
import { fmtNum } from '#domain/format';
import { timeFormat } from '#domain/time';
import { ValueText, valueLabel } from '../../../features/analytics/parts.ts';
import { type Here, hereOf, pageTitle, sessionHref, stageOf, timeOf } from '../../../links.ts';
import { GetBreakdown } from '../../../queries/analytics.ts';
import { hasSessionFilters, ListSessions, SESSIONS_LIMIT } from '../../../queries/sessions.ts';
import { windowArgs } from '../../../queries/window.ts';
import { AppRoute } from '../../../routes.ts';
import { ConsoleKey } from '../../../shell/ConsoleKey.ts';
import { Icon } from '../../../ui/Icon.ts';
import { Page } from '../../../ui/Page.ts';
import { Button, EmptyState, PageHeader, Panel, Skeleton } from '../../../ui/parts.ts';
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
  OpenedSession: { sid: Schema.String, at: Schema.Finite },
});

export const SessionsPage = Html.component({
  name: 'SessionsPage',
  props: Schema.Struct({ route: SessionsRoute }),
  model: Schema.Null,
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
  init: () => null,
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
              },
            }),
          ).pipe(Command.asNoop),
        );
      },
    });
  },
  head: ({ props }) => [Head.title(pageTitle('Sessions', props.route))],
  view: (h) => {
    const { route } = h.props;
    const app = route.params.app;
    const here = hereOf(route);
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
          description: 'Visits to the stage’s pages. Open one for its timeline and replay.',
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
                ? '​'
                : value.sessions.length >= SESSIONS_LIMIT
                  ? `The newest ${fmtNum(SESSIONS_LIMIT)} that match; narrow the range or filters for the rest.`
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
                ? h.p.class('t-secondary px-4 py-6').attr('role', 'alert').children(failureMessage(failure))
                : sessionsLoading(h),
            // Always read from logs: the note holds its line while the first answer loads, and goes on failure.
            failure !== undefined && value === undefined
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
  const when = timeFormat(utc, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
  const day = timeFormat(utc, { month: 'short', day: 'numeric' });
  const clock = timeFormat(utc, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  return h.table
    .class('tbl sessions-table')
    .attr('aria-label', 'Sessions')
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
          h.th.attr('data-shrink', '').children(h.span.class('sr-only').children('Replay')),
        ),
      ),
      h.tbody.children(
        sessions.map((s) => {
          const at = Date.parse(s.start);
          const open = SessionsMessage.OpenedSession({ sid: s.sid, at });
          const device = [s.dev && capitalized(s.dev), s.br, s.os].filter(Boolean).join(' · ');
          // The row opens the session on a click; the link is its way in from the keyboard and to a new tab.
          const cell = () => h.td.on('click', open);
          return h.tr
            .key(s.sid)
            .attrs({ 'data-clickable': '', 'aria-label': `${when(s.start)}, ${s.entry}` })
            .children(
              h.td.attr('data-shrink', '').children(
                h.a
                  .class('link t-secondary tabular')
                  .attrs({
                    href: sessionHref(app, here, s.sid, at),
                    'data-plain': '',
                    'aria-label': when(s.start),
                  })
                  .children(
                    h.span.class('max-sm:hidden').children(when(s.start)),
                    // On a phone the time over the day, as narrow as the column can be.
                    h.span
                      .class('flex flex-col sm:hidden')
                      .children(h.span(clock(s.start)), h.span.class('t-small').children(day(s.start))),
                  ),
              ),
              cell()
                .class('max-sm:max-w-0')
                .children(
                  h.span.class('flex min-w-0 flex-col').children(
                    h.span.class('mono max-w-64 truncate').children(s.entry),
                    // The second line holds its height when there's nothing to say, so every row is as tall.
                    h.span
                      .class('t-small t-secondary truncate')
                      .children(s.ref ?? (s.ch === undefined ? '​' : valueLabel('channel', s.ch))),
                  ),
                ),
              cell().class('max-wide:hidden').attr('data-numeric', '').children(fmtNum(s.pages)),
              cell()
                .class('max-sm:hidden whitespace-nowrap')
                .attr('data-numeric', '')
                .children(fmtSpan(s.durationMs)),
              cell()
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
              cell()
                .class('max-sm:hidden')
                .children(
                  s.user === undefined
                    ? h.span.class('t-secondary').children('Anonymous')
                    : h.span.class('mono t-secondary').attr('title', s.user).children(s.user.slice(0, 10)),
                ),
              cell()
                .attr('data-numeric', '')
                .children(
                  s.errors > 0
                    ? h.span
                        .class('vital-value')
                        .children(h.span.class('tone-dot').attr('data-tone', 'bad'), fmtNum(s.errors))
                    : fmtNum(s.errors),
                ),
              cell().class('max-wide:hidden').attr('data-numeric', '').children(fmtNum(s.events)),
              cell()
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

const sessionsLoading = <M>(h: Html.H<M>) =>
  h.div
    .class('flex flex-col')
    .attr('aria-busy', 'true')
    .children(
      Array.from({ length: 12 }, (_, i) =>
        h.div
          .key(String(i))
          .class('flex h-[53px] items-center gap-6 border-b border-[var(--divider-2)] px-4')
          .children(
            Skeleton(h, 'h-3.5 w-24'),
            Skeleton(h, 'h-3.5').style({ width: `${[30, 22, 40, 26, 34, 20][i % 6]}%` }),
            Skeleton(h, 'ml-auto h-3.5 w-10'),
          ),
      ),
    );
