/**
 * Every app at a glance, trouble first: their prod stages together (how many
 * are up, traffic, errors, cost), then each app's health, traffic, errors,
 * latency, cost and last deploy, with a lock on those whose prod is protected.
 * With apps in more than one org, they're grouped by org, and the list narrows
 * to one org (`?org=`). A column's header sorts each org's apps by it; a row
 * opens the app.
 */
import {
  type AppSummary,
  QUERY_RESOLUTION_MS,
  type SeriesQuery,
  type SeriesResponse,
} from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { absurd, Option, Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, Head, Router, UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { failureMessage, failureOf } from '#domain/errors';
import { fmtMs, fmtNum, fmtPct, fmtUsd, relTime, type Tone } from '#domain/format';
import { groupByOrg, isProtected, statusTone } from '#domain/status';
import { resolutionOf } from '#domain/view';
import { settled, Sparkline } from '../charts/Sparkline.ts';
import { hereOf, orgHref, pageHref } from '../links.ts';
import { ListApps } from '../queries/apps.ts';
import { GetView } from '../queries/observe.ts';
import { windowArgs } from '../queries/window.ts';
import { AppRoute } from '../routes.ts';
import { ConsoleKey } from '../shell/ConsoleKey.ts';
import { AppMark } from '../ui/AppMark.ts';
import { Icon } from '../ui/Icon.ts';
import { MenuButton } from '../ui/MenuButton.ts';
import { Page } from '../ui/Page.ts';
import { Badge, EmptyState, PageHeader, Panel, Skeleton, StatusChip } from '../ui/parts.ts';
import { nextSort, Sort, SortHeader, sortedBy } from '../ui/table.ts';

const AppsRoute = AppRoute.subset(['Apps']);

/** How an app is doing, as one word: firing alerts and a down prod come first. */
export function appHealth(s: AppSummary): { tone: Tone; label: string; rank: number } {
  const alarms = s.alerts?.alarm ?? 0;
  if (alarms > 0) return { tone: 'bad', label: alarms === 1 ? '1 alert' : `${alarms} alerts`, rank: 0 };
  if (!s.health) return { tone: 'muted', label: 'No prod', rank: 4 };
  if (s.health.up === false) return { tone: 'bad', label: 'Down', rank: 1 };
  if (s.health.errorRate > 0.05) return { tone: 'warn', label: 'Errors', rank: 2 };
  if (s.health.up === null) return { tone: 'muted', label: 'Unknown', rank: 3 };
  return { tone: 'ok', label: 'Up', rank: 3 };
}

/**
 * Prod's requests over the last 24 hours, read exactly as the Overview reads its default window
 * (the same query, window and buckets, so the same cached answer): the list and the Overview give
 * one figure. The summary's hourly `traffic` starts on the hour, so it would differ by up to an hour.
 */
const DAY_QUERY: SeriesQuery = { metric: 'requests', stat: 'count', groupBy: 'status' };

/** Each bucket's requests, every status class together. */
const requestsOf = (s: SeriesResponse): number[] =>
  s.timestamps.map((_, i) => s.series.reduce((n, line) => n + (line.values[i] ?? 0), 0));

/** What the app is, in a line: its description, else where prod serves, else its repo. */
const blurbOf = (s: AppSummary): string =>
  s.app.description ?? s.stages.find((st) => st.stage === 'prod')?.host ?? s.app.repo;

interface Day {
  /** The day's read is on its way: the figure waits for it rather than changing under the reader. */
  readonly loading: boolean;
  readonly total: number | undefined;
  /** Each bucket's requests, without the bucket still counting. */
  readonly trend: ReadonlyArray<number>;
}

/** An app's name as the API's (always one: the API wrote it). */
const appNameOf = (name: string) => Option.getOrUndefined(Schema.decodeOption(AppName)(name));
const PROD = StageName.make('prod');

const AppsMessage = UiSchema.TaggedEnum({
  EditedFilter: { value: Schema.String },
  PickedOrg: { value: Schema.String },
  ClickedSort: { key: Schema.String, numeric: Schema.Boolean },
  ClickedRow: { app: Schema.String },
});

/** The org filter's value for every org. Org names are letters, digits and hyphens, so it's none of them. */
const ALL_ORGS = ':all';

export const AppsPage = Html.component({
  name: 'AppsPage',
  props: Schema.Struct({ route: AppsRoute }),
  model: Schema.Struct({ filter: Schema.String, sort: Schema.NullOr(Sort) }),
  message: AppsMessage,
  reads: { prefs: ConsoleKey },
  queries: {
    apps: { query: ListApps, args: () => ({}) },
    days: {
      queryMany: GetView,
      // Every org's apps, so narrowing to one org reads nothing new.
      args: ({ queries, reads }) =>
        AsyncResult.isSuccess(queries.apps)
          ? queries.apps.value.flatMap((s) => {
              const app = s.health === undefined ? undefined : appNameOf(s.app.name);
              return app === undefined
                ? []
                : [
                    {
                      app,
                      stage: PROD,
                      window: windowArgs({}, reads.prefs.refreshMs),
                      res: resolutionOf({}),
                      queries: [DAY_QUERY],
                    },
                  ];
            })
          : [],
    },
  },
}).make({
  init: () => ({ filter: '', sort: null }),
  update: ($, message) => {
    const route = $.props.route;
    switch (message._tag) {
      case 'EditedFilter':
        return $.evolve({ filter: message.value });
      case 'PickedOrg':
        return $.run(
          Router.patchSearch(AppsRoute, route, {
            org: message.value === ALL_ORGS ? undefined : message.value,
          }).pipe(Command.asNoop),
        );
      case 'ClickedSort':
        return $.evolve({ sort: (sort) => nextSort(sort, message.key, message.numeric) });
      case 'ClickedRow': {
        const app = appNameOf(message.app);
        return app === undefined
          ? $.model
          : $.run(
              Router.push(
                AppRoute,
                AppRoute.Overview({
                  params: { app },
                  search: { range: route.search.range, from: route.search.from, to: route.search.to },
                }),
              ).pipe(Command.asNoop),
            );
      }
      default:
        return absurd<never>(message);
    }
  },
  head: () => [Head.title('Apps')],
  view: (h, model) => {
    const { route } = h.props;
    const here = hereOf(route);
    const org = route.search.org;
    const result = h.queries.apps;
    const every = AsyncResult.isSuccess(result) ? result.value : [];
    const orgs = [
      ...new Set([...every.map((s) => s.app.org), ...(org === undefined ? [] : [org])]),
    ].toSorted();
    const header = PageHeader(h, {
      title: 'Apps',
      actions: [
        h.div.class('ctl-wrap w-64 max-sm:w-full').children(
          Icon(h, 'search', 's'),
          h.input
            .class('ctl')
            .attrs({
              type: 'search',
              'aria-label': 'Filter apps',
              placeholder: 'Filter by name or repo',
              autocomplete: 'off',
            })
            .value(model.filter)
            .on('input', ({ value }) => AppsMessage.EditedFilter({ value })),
        ),
        orgs.length > 1
          ? MenuButton(h, {
              key: 'org',
              props: {
                entries: [
                  { value: ALL_ORGS, label: 'All orgs', selected: org === undefined },
                  ...orgs.map((o) => ({ value: o, label: o, selected: o === org })),
                ],
                text: org ?? 'All orgs',
                label: 'Org filter',
                look: 'picker',
                align: 'end',
              },
              onEmit: { Picked: ({ value }) => AppsMessage.PickedOrg({ value }) },
            })
          : null,
      ],
    });
    if (AsyncResult.isInitial(result)) {
      return Page(h, {
        children: [
          header,
          summaryLoading(h),
          Panel(h, {
            label: 'Apps',
            flush: true,
            children: [
              h.div
                .class('grid gap-px')
                .attr('aria-busy', 'true')
                .children(
                  ['w-28', 'w-20', 'w-32', 'w-24'].map((w) =>
                    h.div
                      .key(w)
                      .class('apps-skeleton-row')
                      .children(
                        Skeleton(h, 'h-7 w-7 rounded-lg'),
                        h.div
                          .class('grid gap-1.5')
                          .children(Skeleton(h, `h-3.5 ${w}`), Skeleton(h, 'h-3 w-64 max-w-full')),
                        Skeleton(h, 'h-3.5 w-20 max-sm:hidden'),
                      ),
                  ),
                ),
            ],
          }),
        ],
      });
    }
    if (!AsyncResult.isSuccess(result)) {
      const failure = failureOf(result);
      return Page(h, {
        children: [
          header,
          Panel(h, {
            label: 'Apps',
            children: [
              h.p
                .class('t-secondary')
                .attr('role', 'alert')
                .children(failure === undefined ? "The apps couldn't be read." : failureMessage(failure)),
            ],
          }),
        ],
      });
    }
    if (every.length === 0) {
      return Page(h, {
        children: [
          header,
          Panel(h, {
            label: 'Apps',
            children: [
              EmptyState(h, {
                title: 'No apps yet',
                children: [
                  'Create one with ',
                  h.code.class('mono').children('plat init my-app'),
                  ', then ',
                  h.code.class('mono').children('plat apps create my-app --repo you/my-app'),
                  '.',
                ],
              }),
            ],
          }),
        ],
      });
    }
    const apps = org === undefined ? every : every.filter((s) => s.app.org === org);
    const days = new Map(
      h.queries.days.map((entry): [string, Day] => {
        const r = entry.result;
        if (!AsyncResult.isSuccess(r)) {
          // A failed read keeps the summary's own hours rather than a blank.
          return [entry.args.app, { loading: !AsyncResult.isFailure(r), total: undefined, trend: [] }];
        }
        const response = r.value.responses[0];
        if (response === undefined) return [entry.args.app, { loading: false, total: undefined, trend: [] }];
        const traffic = requestsOf(response);
        const starts = response.timestamps.map((t) => Date.parse(t));
        return [
          entry.args.app,
          {
            loading: false,
            total: traffic.reduce((n, v) => n + v, 0),
            trend: settled(traffic, starts, QUERY_RESOLUTION_MS[response.res], r.value.at),
          },
        ];
      }),
    );
    const dayOf = (s: AppSummary): Day => {
      const day = days.get(s.app.name);
      if (day !== undefined && (day.loading || day.total !== undefined)) return day;
      const traffic = s.traffic ?? [];
      return {
        loading: false,
        total: s.traffic === undefined ? undefined : traffic.reduce((n, v) => n + v, 0),
        trend: traffic,
      };
    };
    const needle = model.filter.trim().toLowerCase();
    const matching =
      needle === ''
        ? apps
        : apps.filter((s) =>
            [s.app.name, s.app.description ?? '', s.app.repo].some((v) => v.toLowerCase().includes(needle)),
          );
    // Trouble first, then by name (app-2 before app-11), unless a column says otherwise.
    const byHealth = matching.toSorted(
      (a, b) =>
        appHealth(a).rank - appHealth(b).rank ||
        a.app.name.localeCompare(b.app.name, undefined, { numeric: true }),
    );
    const shown = sortedBy(byHealth, model.sort, (s, key) => {
      switch (key) {
        case 'app':
          return s.app.name;
        case 'status':
          return appHealth(s).rank;
        case 'traffic':
          return dayOf(s).total ?? -1;
        case 'errors':
          return s.health?.errorRate ?? -1;
        case 'p95':
          return s.health?.p95 ?? -1;
        case 'cost':
          return s.costMonthToDateUsd ?? -1;
        default:
          return s.lastDeployment?.createdAt ?? '';
      }
    });
    // Apps by org when the list holds more than one org's; the sort orders each org's apps.
    const groups = org === undefined ? groupByOrg(shown) : [{ org: undefined, apps: shown }];
    const sortHeader = (label: string, key: string, numeric = false) =>
      SortHeader(h, {
        label,
        key,
        sort: model.sort,
        onSort: AppsMessage.ClickedSort({ key, numeric }),
        numeric,
      });
    const title = `${shown.length} ${shown.length === 1 ? 'app' : 'apps'}${org === undefined ? '' : ` in ${org}`}`;

    return Page(h, {
      children: [
        header,
        summary(h, apps),
        Panel(h, {
          label: title,
          flush: true,
          children: [
            shown.length === 0
              ? EmptyState(h, { title: 'No app matches', children: ['Try another name.'] })
              : h.div.class('apps-table').children(
                  h.table.class('tbl').children(
                    h.thead.children(
                      h.tr.children(
                        sortHeader('App', 'app'),
                        sortHeader('Status', 'status'),
                        sortHeader('Requests · 24h', 'traffic', true),
                        sortHeader('5xx · 1h', 'errors', true),
                        sortHeader('p95 · 1h', 'p95', true),
                        sortHeader('Cost · MTD', 'cost', true),
                        sortHeader('Last deploy', 'deployed', true),
                      ),
                    ),
                    groups.map((g) =>
                      h.tbody.key(g.org ?? ':all').children(
                        g.org === undefined ? null : groupRow(h, g.org, g.apps.length, here),
                        g.apps.map((s) => appRow(h, s, dayOf(s), here)),
                      ),
                    ),
                  ),
                ),
          ],
        }),
      ],
    });
  },
});

type Msg = typeof AppsMessage.Type;

/** How many serve, and whether they're up: "3 up · 1 alerting", "2 with a prod stage · 1 down". */
const appsNote = (apps: ReadonlyArray<AppSummary>): string => {
  const withProd = apps.filter((s) => s.health).length;
  const down = apps.filter((s) => s.health?.up === false).length;
  const up = apps.filter((s) => s.health?.up === true).length;
  const alerting = apps.filter((s) => (s.alerts?.alarm ?? 0) > 0).length;
  return [
    withProd < apps.length ? `${withProd} with a prod stage` : '',
    up > 0 ? `${up} up` : '',
    down > 0 ? `${down} down` : '',
    alerting > 0 ? `${alerting} alerting` : '',
  ]
    .filter((part) => part !== '')
    .join(' · ');
};

/** The apps' prod stages together: how many, their traffic and errors over the last hour, and their cost. */
const summary = (h: Html.H<Msg>, apps: ReadonlyArray<AppSummary>) => {
  const reqPerMin = apps.reduce((n, s) => n + (s.health?.reqPerMin ?? 0), 0);
  // Each app's 5xx share weighed by its traffic: the share of all their requests.
  const failing = apps.reduce((n, s) => n + (s.health ? s.health.errorRate * s.health.reqPerMin : 0), 0);
  const rate = reqPerMin > 0 ? failing / reqPerMin : null;
  const cost = apps.reduce((n, s) => n + (s.costMonthToDateUsd ?? 0), 0);
  const cell = (label: string, value: string, note: string, tone?: 'bad') =>
    h.div
      .key(label)
      .class('summary-cell')
      .children(
        h.div.class('summary-label').children(label),
        h.div
          .class('summary-figure')
          .children(
            h.span.class('summary-value').attr('data-tone', tone).children(value),
            h.span.class('summary-note').children(note),
          ),
      );
  return h.div.class('summary-strip').children(
    cell('Apps', String(apps.length), appsNote(apps)),
    cell('Requests', `${fmtNum(reqPerMin)}/min`, 'prod stages, last hour'),
    // Red past 1%, as an app's own 5xx cell is; a firing alert is the Apps cell's to say.
    cell(
      '5xx rate',
      rate === null ? '—' : fmtPct(rate),
      'of those requests',
      (rate ?? 0) > 0.01 ? 'bad' : undefined,
    ),
    cell('Cost', fmtUsd(cost), 'month to date'),
  );
};

const summaryLoading = (h: Html.H<Msg>) =>
  h.div
    .class('summary-strip')
    .attr('aria-busy', 'true')
    .children(
      ['apps', 'requests', 'errors', 'cost'].map((k) =>
        h.div.key(k).class('summary-cell').children(Skeleton(h, 'h-4 w-16'), Skeleton(h, 'mt-1 h-6 w-28')),
      ),
    );

/** An org's heading row in the list: its name, to its page, and how many of its apps are listed. */
const groupRow = (h: Html.H<Msg>, org: string, count: number, here: ReturnType<typeof hereOf>) =>
  h.tr.class('apps-group').children(
    h.th.attrs({ colspan: '7', scope: 'rowgroup' }).children(
      h.span.class('flex items-center gap-2').children(
        h.span.class('apps-group-mark').attr('aria-hidden', 'true').children(org.slice(0, 1)),
        h.a
          .class('link font-medium')
          .attrs({ href: orgHref(here, org), 'data-plain': '' })
          .children(org),
        h.span.class('t-secondary font-normal').children(count === 1 ? '1 app' : `${count} apps`),
      ),
    ),
  );

const appRow = (h: Html.H<Msg>, s: AppSummary, day: Day, here: ReturnType<typeof hereOf>) => {
  const health = appHealth(s);
  const name = appNameOf(s.app.name);
  const rate = s.health?.errorRate;
  const d = s.lastDeployment;
  return h.tr
    .key(s.app.name)
    .attr('data-clickable', '')
    .on('click', AppsMessage.ClickedRow({ app: s.app.name }))
    .children(
      h.td.attr('data-cell', 'app').children(
        // The mark is drawn first but comes last: a row reads from the app's name.
        h.div.class('apps-app').children(
          h.span.class('apps-app-name').children(
            name === undefined
              ? h.span.class('font-medium').children(s.app.name)
              : h.a
                  .class('link font-medium')
                  .attrs({ href: pageHref(name, 'Overview', { time: here.time }), 'data-plain': '' })
                  .children(s.app.name),
            isProtected(s.app, 'prod')
              ? h.span
                  .class('inline-flex t-secondary')
                  .attr('title', 'Prod is protected')
                  .children(
                    Icon(h, 'lock-private', 's'),
                    h.span.class('sr-only').children('Prod is protected'),
                  )
              : null,
          ),
          h.span.class('apps-app-blurb').attr('title', blurbOf(s)).children(blurbOf(s)),
          AppMark(h, s.app.name, 'm'),
        ),
      ),
      h.td
        .attr('data-cell', 'status')
        .children(
          health.tone === 'bad' && (s.alerts?.alarm ?? 0) > 0
            ? Badge(h, health.label, 'bad')
            : StatusChip(h, health.tone, health.label),
        ),
      h.td
        .attr('data-cell', 'traffic')
        .children(
          day.loading
            ? h.div
                .class('flex h-[22px] items-center gap-3')
                .attr('aria-busy', 'true')
                .children(Skeleton(h, 'h-3.5 w-24'), Skeleton(h, 'h-3 w-8'))
            : h.div
                .class('flex items-center gap-3')
                .children(
                  Sparkline(h, day.trend, { width: 96, height: 24 }),
                  h.span
                    .class('apps-figure tabular')
                    .children(day.total === undefined ? '—' : fmtNum(day.total)),
                ),
        ),
      h.td
        .attrs({
          'data-numeric': '',
          'data-cell': 'errors',
          'data-tone': rate !== undefined && rate > 0.01 ? 'bad' : undefined,
        })
        .children(rate === undefined ? '—' : fmtPct(rate)),
      h.td.attrs({ 'data-numeric': '', 'data-cell': 'p95' }).children(fmtMs(s.health?.p95)),
      h.td.attrs({ 'data-numeric': '', 'data-cell': 'cost' }).children(fmtUsd(s.costMonthToDateUsd)),
      h.td.attrs({ 'data-numeric': '', 'data-cell': 'deployed' }).children(
        d === undefined
          ? h.span.class('t-secondary').children('Never')
          : h.span.class('inline-flex items-center justify-end gap-2 whitespace-nowrap').children(
              h.span.class('dot').attrs({
                'data-tone': statusTone(d.status),
                title: d.status,
                'aria-label': d.status,
                role: 'img',
              }),
              h.span.class('mono t-secondary').children(d.commit?.slice(0, 7) ?? d.stage),
              h.span.class('t-secondary').children(relTime(d.createdAt)),
            ),
      ),
    );
};
