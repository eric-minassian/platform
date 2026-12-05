/**
 * Every app at a glance, trouble first: their prod stages together (how many
 * are up, traffic, errors, cost), then each app's health, its traffic, errors
 * and latency over the last day, cost and last deploy, with a lock on those
 * whose prod is protected.
 * With apps in more than one org, they're grouped by org, and the list narrows
 * to one org (`?org=`). A column's header sorts each org's apps by it; a row
 * opens the app.
 */
import { type AppSummary, QUERY_RESOLUTION_MS, type SeriesResponse } from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { absurd, Effect, Option, Schema, Stream } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, Head, Mount, Router, UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { failureOf } from '#domain/errors';
import { fmtMs, fmtNum, fmtPct, fmtUsd, pctDigits, relTime, type Tone } from '#domain/format';
import { groupByOrg, isProtected, statusTone } from '#domain/status';
import { HISTOGRAM_QUERY, STATUS_QUERY, type TrafficTotals, trafficTotals } from '#domain/traffic';
import { resolutionOf } from '#domain/view';
import { settled, Sparkline } from '../charts/Sparkline.ts';
import { RememberListedHeads } from '../features/overview/head.ts';
import { hereOf, orgHref, pageHref } from '../links.ts';
import { ListApps } from '../queries/apps.ts';
import { GetView } from '../queries/observe.ts';
import { stageMemory } from '../queries/remembered.ts';
import { windowArgs } from '../queries/window.ts';
import { AppRoute } from '../routes.ts';
import { ConsoleKey } from '../shell/ConsoleKey.ts';
import { AppMark } from '../ui/AppMark.ts';
import { ErrorState } from '../ui/ErrorState.ts';
import { Icon } from '../ui/Icon.ts';
import { MenuButton } from '../ui/MenuButton.ts';
import { Page } from '../ui/Page.ts';
import {
  EmptyLoading,
  EmptyState,
  Ghost,
  PageHeader,
  Panel,
  Skeleton,
  SkeletonText,
  StatusChip,
} from '../ui/parts.ts';
import { Row, RowLink } from '../ui/rows.ts';
import { nextSort, Sort, SortHeader, sortedBy } from '../ui/table.ts';

const AppsRoute = AppRoute.subset(['Apps']);

/**
 * How an app is doing, in a word, and its firing alerts beside it ("Up · 1 alert"): the word counts
 * as the list's summary counts ("4 up · 1 alerting"). Firing alerts and a down prod sort first.
 */
export function appHealth(s: AppSummary): {
  tone: Tone;
  label: string;
  alerts: string | undefined;
  rank: number;
} {
  const alarms = s.alerts?.alarm ?? 0;
  const alerts = alarms === 0 ? undefined : alarms === 1 ? '1 alert' : `${alarms} alerts`;
  const word = (tone: Tone, label: string, rank: number) => ({
    tone,
    label,
    alerts,
    rank: alerts === undefined ? rank : 0,
  });
  if (!s.health) return word('muted', 'No prod', 4);
  if (s.health.up === false) return word('bad', 'Down', 1);
  if (s.health.errorRate > 0.05) return word('warn', 'Errors', 2);
  if (s.health.up === null) return word('muted', 'Unknown', 3);
  return word('ok', 'Up', 3);
}

/**
 * The strip's figures as they last read (Apps, its note, Requests, 5xx rate, Cost), by the org it
 * was narrowed to, so its next load holds their widths and nothing beside them moves when they land.
 */
const figuresMemory = stageMemory('apps-figures', Schema.Array(Schema.String));

const figuresKey = (org: string | undefined) => org ?? '';

const rememberedFigures = (key: string) => {
  const values = figuresMemory.read(key);
  return values === null ? null : { key, values };
};

const rememberedList = (key: string) => {
  const shown = listMemory.read(key);
  return shown === null ? null : { key, shown };
};

/** Keeps the strip's figures once all of them are read, and again as they change. */
const RememberFigures = Mount.make(
  'RememberFigures',
  { args: { key: Schema.String, figures: Schema.NullOr(Schema.Array(Schema.String)) } },
  (_strip: HTMLElement, initial, changes) =>
    Effect.gen(function* () {
      const keep = (args: typeof initial) =>
        args.figures === null ? Effect.void : figuresMemory.write(args.key, args.figures);
      yield* keep(initial);
      yield* Stream.runForEach(changes, keep);
      return yield* Effect.never;
    }),
);

/**
 * The list as it last read, by the org it was narrowed to: each org's heading (none when the list
 * held one org's apps) and how many apps under it, so its next load holds as many rows.
 */
const ListShown = Schema.Array(Schema.Struct({ org: Schema.NullOr(Schema.String), apps: Schema.Finite }));
type ListShown = typeof ListShown.Type;

const listMemory = stageMemory('apps-list', ListShown);

const RememberList = Command.make(
  'RememberAppsList',
  { args: { key: Schema.String, shown: ListShown } },
  ({ key, shown }) => listMemory.write(key, shown),
);

/** The list's shape: every app it holds (narrowed to `org`), as a load lists them with no filter typed. */
const listShownOf = (every: ReadonlyArray<AppSummary>, org: string | undefined): ListShown =>
  (org === undefined
    ? groupByOrg(every)
    : [{ org: undefined, apps: every.filter((s) => s.app.org === org) }]
  ).map((g) => ({ org: g.org ?? null, apps: g.apps.length }));

/** Each bucket's requests, every status class together. */
const requestsOf = (s: SeriesResponse): number[] =>
  s.timestamps.map((_, i) => s.series.reduce((n, line) => n + (line.values[i] ?? 0), 0));

/** What the app is, in a line: its description, else where prod serves, else its repo. */
const blurbOf = (s: AppSummary): string =>
  s.app.description ?? s.stages.find((st) => st.stage === 'prod')?.host ?? s.app.repo;

/**
 * Prod over the last 24 hours, every figure of a row over the one window. It's read exactly as the
 * Overview reads its default window (the same queries, window and buckets, so the same cached
 * answer): the list and the Overview give one figure.
 */
interface Day {
  /** The day's read is on its way: the figures wait for it rather than changing under the reader. */
  readonly loading: boolean;
  /** Absent when the read failed (requests then come from the summary's hourly traffic). */
  readonly totals: TrafficTotals | undefined;
  readonly requests: number | undefined;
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
  /** The apps answered: the list's shape is remembered. */
  ChangedApps: {},
});

/** The org filter's value for every org. Org names are letters, digits and hyphens, so it's none of them. */
const ALL_ORGS = ':all';

export const AppsPage = Html.component({
  name: 'AppsPage',
  props: Schema.Struct({ route: AppsRoute }),
  model: Schema.Struct({
    filter: Schema.String,
    sort: Schema.NullOr(Sort),
    /** The strip's figures as they read last time, for the org the page opened on (`key`). */
    figures: Schema.NullOr(Schema.Struct({ key: Schema.String, values: Schema.Array(Schema.String) })),
    /** The list's shape as it read last time, for the org the page opened on (`key`). */
    list: Schema.NullOr(Schema.Struct({ key: Schema.String, shown: ListShown })),
  }),
  message: AppsMessage,
  reads: { prefs: ConsoleKey },
  queries: {
    apps: { query: ListApps, args: () => ({}), onChange: () => AppsMessage.ChangedApps() },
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
                      queries: [STATUS_QUERY, HISTOGRAM_QUERY],
                    },
                  ];
            })
          : [],
    },
  },
}).make({
  init: ({ props }) => ({
    filter: '',
    sort: null,
    figures: rememberedFigures(figuresKey(props.route.search.org)),
    list: rememberedList(figuresKey(props.route.search.org)),
  }),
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
      case 'ChangedApps': {
        const apps = $.queries.apps;
        if (!AsyncResult.isSuccess(apps)) return $.model;
        const key = figuresKey(route.search.org);
        const shown = listShownOf(apps.value, route.search.org);
        // Each app's prod header as well, so an Overview opened from here is drawn as it will be.
        const heads = apps.waiting
          ? []
          : [RememberListedHeads.make({ apps: apps.value }).pipe(Command.asNoop)];
        return $.model.list?.key === key && JSON.stringify($.model.list.shown) === JSON.stringify(shown)
          ? $.run(...heads)
          : $.evolve({ list: { key, shown } }).run(
              RememberList.make({ key, shown }).pipe(Command.asNoop),
              ...heads,
            );
      }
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
        // There from the first paint, so the filter beside it never slides; it waits for the apps' orgs.
        MenuButton(h, {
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
            disabled: orgs.length < 2 && org === undefined,
          },
          onEmit: { Picked: ({ value }) => AppsMessage.PickedOrg({ value }) },
        }),
      ],
    });
    if (AsyncResult.isInitial(result)) {
      return Page(h, {
        children: [
          header,
          summaryLoading(h, model.figures?.key === figuresKey(org) ? model.figures.values : null),
          Panel(h, {
            label: 'Apps',
            flush: true,
            children: [
              listLoading(h, model.list?.key === figuresKey(org) ? model.list.shown : null, model.sort),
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
              ErrorState(h, {
                key: 'error',
                props: {
                  title: "Couldn't load the apps",
                  waiting: result.waiting,
                  ...(failure === undefined ? {} : { failure }),
                },
              }),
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
                icon: 'grid-view',
                title: 'No apps yet',
                children: [
                  'Create one with ',
                  h.code.class('mono whitespace-nowrap').children('plat init my-app'),
                  ', then ',
                  h.code
                    .class('mono whitespace-nowrap')
                    .children('plat apps create my-app --repo you/my-app'),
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
        const none = { totals: undefined, requests: undefined, trend: [] };
        if (!AsyncResult.isSuccess(r)) {
          // A failed read keeps the summary's own hours rather than a blank.
          return [entry.args.app, { loading: !AsyncResult.isFailure(r), ...none }];
        }
        const [status, histogram] = r.value.responses;
        if (status === undefined || histogram === undefined) {
          return [entry.args.app, { loading: false, ...none }];
        }
        const traffic = requestsOf(status);
        const starts = status.timestamps.map((t) => Date.parse(t));
        const totals = trafficTotals(status, histogram);
        return [
          entry.args.app,
          {
            loading: false,
            totals,
            requests: totals.requests,
            trend: settled(traffic, starts, QUERY_RESOLUTION_MS[status.res], r.value.at),
          },
        ];
      }),
    );
    const dayOf = (s: AppSummary): Day => {
      const day = days.get(s.app.name);
      if (day !== undefined && (day.loading || day.totals !== undefined)) return day;
      const traffic = s.traffic ?? [];
      return {
        loading: false,
        totals: undefined,
        requests: s.traffic === undefined ? undefined : traffic.reduce((n, v) => n + v, 0),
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
          return dayOf(s).requests ?? -1;
        case 'errors':
          return rateOf(dayOf(s).totals) ?? -1;
        case 'p95':
          return dayOf(s).totals?.p95 ?? -1;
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
    // One number of decimals down the 5xx column, so its figures line up.
    const digits = pctDigits(shown.flatMap((s) => rateOf(dayOf(s).totals) ?? []));

    return Page(h, {
      children: [
        header,
        summary(
          h,
          apps,
          apps.flatMap((s) => (s.health === undefined ? [] : [dayOf(s)])),
          {
            key: figuresKey(org),
            remembered: model.figures?.key === figuresKey(org) ? model.figures.values : null,
          },
        ),
        Panel(h, {
          label: title,
          flush: true,
          children: [
            shown.length === 0
              ? EmptyState(h, {
                  icon: 'search',
                  title: org === undefined ? 'No app matches' : `No app in ${org} matches`,
                  children: ['Try another name or repo.'],
                })
              : h.div.class('apps-table').children(
                  h.table.class('tbl').children(
                    h.thead.children(
                      h.tr.children(COLUMNS.map((c) => sortHeader(c.label, c.key, c.numeric))),
                    ),
                    groups.map((g) =>
                      h.tbody.key(g.org ?? ':all').children(
                        g.org === undefined ? null : groupRow(h, g.org, g.apps.length, here),
                        g.apps.map((s) => appRow(h, s, dayOf(s), here, digits)),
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

/** A share of requests answered with a 5xx; none without requests. */
const rateOf = (totals: TrafficTotals | undefined) =>
  totals === undefined || totals.requests === 0 ? undefined : totals.errors / totals.requests;

/**
 * The apps' prod stages together: how many, their requests and 5xx share over the table's 24 hours
 * (from the rows' own reads, so the strip and the rows agree), and their cost.
 */
const summary = (
  h: Html.H<Msg>,
  apps: ReadonlyArray<AppSummary>,
  days: ReadonlyArray<Day>,
  figures: { readonly key: string; readonly remembered: ReadonlyArray<string> | null },
) => {
  const loading = days.some((d) => d.loading);
  const read = days.flatMap((d) => (d.totals === undefined ? [] : [d.totals]));
  const requests = read.reduce((n, t) => n + t.requests, 0);
  const rate = requests > 0 ? read.reduce((n, t) => n + t.errors, 0) / requests : null;
  const cost = apps.reduce((n, s) => n + (s.costMonthToDateUsd ?? 0), 0);
  // A row whose read failed isn't in the figures: the note says the total covers fewer stages.
  const partial = !loading && read.length < days.length;
  const shown = {
    apps: String(apps.length),
    note: appsNote(apps),
    requests: loading ? null : fmtNum(requests),
    rate: loading ? null : rate === null ? '—' : fmtPct(rate),
    cost: fmtUsd(cost),
  };
  const like = figures.remembered;
  return (
    h.div
      // Its own node, not the loading strip's, so the figures' keeper mounts with it.
      .key('summary')
      .class('summary-strip')
      .onMount(
        RememberFigures({
          key: figures.key,
          figures:
            shown.requests === null || shown.rate === null
              ? null
              : [shown.apps, shown.note, shown.requests, shown.rate, shown.cost],
        }),
      )
      .children(
        summaryCell(h, 'Apps', shown.apps, shown.note),
        summaryCell(
          h,
          'Requests',
          shown.requests,
          partial ? `${read.length} of ${days.length} prod stages, 24h` : 'prod stages, last 24 hours',
          { like: like?.[2] },
        ),
        // Red past 1%, as an app's own 5xx cell is; a firing alert is the Apps cell's to say.
        summaryCell(h, '5xx rate', shown.rate, 'of those requests', {
          like: like?.[3] ?? '0.25%',
          tone: (rate ?? 0) > 0.01 ? 'bad' : undefined,
        }),
        summaryCell(h, 'Cost', shown.cost, 'month to date'),
      )
  );
};

/**
 * A figure of the strip: its label, its value (while it's read, a shimmer in the shape of what it
 * read last time, `like`, else of a usual figure) and its note, beside the value or, where the cell
 * is narrow, under it (by the cell's width, not the value's). `note` null is one still being read,
 * also held in its `like` shape.
 */
const summaryCell = (
  h: Html.H<Msg>,
  label: string,
  value: string | null,
  note: string | null,
  options: {
    readonly like?: string | undefined;
    readonly noteLike?: string | undefined;
    readonly tone?: 'bad' | undefined;
  } = {},
) =>
  h.div
    .key(label)
    .class('summary-cell')
    .children(
      h.div.class('summary-label').children(label),
      h.div.class('summary-figure').children(
        value !== null
          ? h.span.class('summary-value').attr('data-tone', options.tone).children(value)
          : // A figure's own shape, so a note beside it stays put as it lands.
            h.span.class('summary-value').children(SkeletonText(h, options.like ?? '12.3K')),
        // Its full words on hover where the cell's width cuts it short.
        h.span
          .class('summary-note')
          .attr('title', note ?? undefined)
          .children(note ?? SkeletonText(h, options.noteLike ?? '4 up')),
      ),
    );

/**
 * The strip while the apps are read: the cells as they'll be, their labels and fixed notes already
 * there, the figures in the shape they read last time.
 */
const summaryLoading = (h: Html.H<Msg>, like: ReadonlyArray<string> | null) =>
  h.div
    .key('summary-loading')
    .class('summary-strip')
    .attr('aria-busy', 'true')
    .children(
      summaryCell(h, 'Apps', null, null, { like: like?.[0] ?? '4', noteLike: like?.[1] }),
      summaryCell(h, 'Requests', null, 'prod stages, last 24 hours', { like: like?.[2] }),
      summaryCell(h, '5xx rate', null, 'of those requests', { like: like?.[3] ?? '0.25%' }),
      summaryCell(h, 'Cost', null, 'month to date', { like: like?.[4] ?? '$1.20' }),
    );

/** The list's columns, by their sort keys. */
const COLUMNS = [
  { label: 'App', key: 'app', numeric: false },
  { label: 'Status', key: 'status', numeric: false },
  { label: 'Requests · 24h', key: 'traffic', numeric: true },
  { label: '5xx · 24h', key: 'errors', numeric: true },
  { label: 'p95 · 24h', key: 'p95', numeric: true },
  { label: 'Cost · MTD', key: 'cost', numeric: true },
  { label: 'Last deploy', key: 'deployed', numeric: true },
] as const;

/**
 * The list while the apps are read: the table as it will be, with each org's heading and as many
 * rows under it as it had last time (a first visit: four, under no heading), each row's cells
 * held in their places and line heights, so a phone's stacked rows are as tall as they'll be too.
 */
const listLoading = (h: Html.H<Msg>, shown: ListShown | null, sort: Sort | null) =>
  shown !== null && shown.length === 0
    ? EmptyLoading(h, {
        body: 'Create one with plat init my-app, then plat apps create my-app --repo you/my-app.',
      })
    : h.div
        .class('apps-table')
        .attr('aria-busy', 'true')
        .children(
          h.table.class('tbl').children(
            h.thead.children(
              h.tr.children(
                COLUMNS.map((c) =>
                  SortHeader(h, {
                    label: c.label,
                    key: c.key,
                    sort,
                    onSort: AppsMessage.ClickedSort({ key: c.key, numeric: c.numeric }),
                    numeric: c.numeric,
                  }),
                ),
              ),
            ),
            (shown ?? [{ org: null, apps: 4 }]).map((g, i) =>
              h.tbody.key(g.org ?? `:${i}`).children(
                g.org === null
                  ? null
                  : h.tr
                      .class('apps-group')
                      .children(
                        h.th
                          .attrs({ colspan: '7', scope: 'rowgroup' })
                          .children(
                            h.span
                              .class('flex items-center gap-2')
                              .children(
                                Skeleton(h, 'size-4 rounded-full'),
                                SkeletonText(h, g.org),
                                h.span
                                  .class('font-normal')
                                  .children(SkeletonText(h, g.apps === 1 ? '1 app' : `${g.apps} apps`)),
                              ),
                          ),
                      ),
                Array.from({ length: g.apps }, (_, j) => appRowLoading(h, j)),
              ),
            ),
          ),
        );

const NAMES_LIKE = ['shortlinks', 'atlas', 'inbox', 'notes'];

/** A row of the list while it's read: its cells, their words' and figures' shapes on their lines. */
const appRowLoading = (h: Html.H<Msg>, i: number) =>
  h.tr
    .key(String(i))
    .children(
      h.td
        .attr('data-cell', 'app')
        .children(
          h.div
            .class('apps-app')
            .children(
              h.span
                .class('apps-app-name font-medium')
                .children(SkeletonText(h, NAMES_LIKE[i % NAMES_LIKE.length]!)),
              h.span.class('apps-app-blurb').children(SkeletonText(h, 'Reads feeds and keeps an index')),
              Skeleton(h, 'h-7 w-7 rounded-lg [grid-area:mark]'),
            ),
        ),
      h.td.attr('data-cell', 'status').children(Ghost(h, 'rounded-full', [StatusChip(h, 'ok', 'Up')])),
      h.td
        .attr('data-cell', 'traffic')
        .children(
          h.div
            .class('flex items-center gap-3')
            .children(
              Skeleton(h, 'h-6 w-24'),
              h.span.class('apps-figure tabular').children(SkeletonText(h, '12.3K')),
            ),
        ),
      h.td.attrs({ 'data-numeric': '', 'data-cell': 'errors' }).children(SkeletonText(h, '0.25%')),
      h.td.attrs({ 'data-numeric': '', 'data-cell': 'p95' }).children(SkeletonText(h, '240ms')),
      h.td.attrs({ 'data-numeric': '', 'data-cell': 'cost' }).children(SkeletonText(h, '$1.20')),
      h.td
        .attrs({ 'data-numeric': '', 'data-cell': 'deployed' })
        .children(h.span.class('t-secondary whitespace-nowrap').children(SkeletonText(h, 'a1b2c3d 3h ago'))),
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

const appRow = (
  h: Html.H<Msg>,
  s: AppSummary,
  day: Day,
  here: ReturnType<typeof hereOf>,
  /** The 5xx column's decimals. */
  digits: number,
) => {
  const health = appHealth(s);
  const name = appNameOf(s.app.name);
  const rate = rateOf(day.totals);
  // The day's figures wait for its read, each a shimmer in the shape of a figure like it, on the
  // line it will take (a phone stacks each under its name, so the line's height is the row's).
  const figure = (text: string, like: string) => (day.loading ? SkeletonText(h, like) : text);
  const d = s.lastDeployment;
  // A click anywhere on the row opens the app; its name is the link (to open in a tab).
  return Row(h, { open: AppsMessage.ClickedRow({ app: s.app.name }) })
    .key(s.app.name)
    .children(
      h.td.attr('data-cell', 'app').children(
        // The mark is drawn first but comes last: a row reads from the app's name.
        h.div.class('apps-app').children(
          h.span.class('apps-app-name').children(
            name === undefined
              ? h.span.class('font-medium').children(s.app.name)
              : RowLink(h, pageHref(name, 'Overview', { time: here.time }))
                  .class('font-medium')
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
          h.span
            .class('apps-status')
            .children(
              StatusChip(h, health.tone, health.label),
              health.alerts === undefined ? null : h.span.class('apps-status-alerts').children(health.alerts),
            ),
        ),
      h.td.attr('data-cell', 'traffic').children(
        day.loading
          ? h.div
              .class('flex items-center gap-3')
              .attr('aria-busy', 'true')
              .children(
                Skeleton(h, 'h-6 w-24'),
                h.span.class('apps-figure tabular').children(SkeletonText(h, '12.3K')),
              )
          : h.div
              .class('flex items-center gap-3')
              .children(
                Sparkline(h, day.trend, { width: 96, height: 24 }),
                h.span
                  .class('apps-figure tabular')
                  .children(day.requests === undefined ? '—' : fmtNum(day.requests)),
              ),
      ),
      h.td
        .attrs({
          'data-numeric': '',
          'data-cell': 'errors',
          'data-tone': rate !== undefined && rate > 0.01 ? 'bad' : undefined,
        })
        .children(figure(rate === undefined ? '—' : fmtPct(rate, digits), '0.25%')),
      h.td
        .attrs({ 'data-numeric': '', 'data-cell': 'p95' })
        .children(figure(fmtMs(day.totals?.p95), '240ms')),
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
