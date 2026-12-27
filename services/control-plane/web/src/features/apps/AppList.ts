/**
 * Apps, as cards or as rows of one table: each with what's live on prod, its day's requests, what
 * needs attention and the month's cost, and a menu to its settings or to delete it. On Apps they
 * come under their orgs; an org's page lists its own.
 *
 * An app's trouble is said, its health isn't: a card with nothing beside its name is up. The day's
 * figures are read exactly as an app's Overview reads them (the same queries over the same window,
 * so the same cached answer), and the two agree.
 */
import '../../styles/apps.css';
import {
  type AppSummary,
  type DeploymentRecord,
  PROD_STAGE,
  QUERY_RESOLUTION_MS,
  type SeriesResponse,
} from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, UiSchema, type View } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { DAY, DAY_RES } from '#domain/day';
import { byName, deletionOf, prodHostOf, stagesUp, deploymentTitle } from '#domain/deployments';
import { failureOf } from '#domain/errors';
import { agoFormat, counted, fmtNum, fmtUsd, monthName, shortId, type Tone } from '#domain/format';
import { groupByOrg, isProtected } from '#domain/status';
import { HISTOGRAM_QUERY, STATUS_QUERY } from '#domain/traffic';
import { settled, Sparkline } from '../../charts/Sparkline.ts';
import { hereOf, orgHref, pageHref, settingsHref } from '../../links.ts';
import { Navigate } from '../../navigate.ts';
import { ListApps } from '../../queries/apps.ts';
import { GetView } from '../../queries/observe.ts';
import { stageMemory } from '../../queries/remembered.ts';
import { windowArgs } from '../../queries/window.ts';
import { AppRoute } from '../../routes.ts';
import { ConsoleKey } from '../../shell/ConsoleKey.ts';
import { AppMark } from '../../ui/AppMark.ts';
import { ErrorState } from '../../ui/ErrorState.ts';
import { NoMatches } from '../../ui/Filters.ts';
import { Icon } from '../../ui/Icon.ts';
import { MenuButton } from '../../ui/MenuButton.ts';
import { OrgMark } from '../../ui/OrgMark.ts';
import { EmptyLoading, EmptyState, Skeleton, SkeletonText, Status } from '../../ui/parts.ts';
import { LinkItem, LinkRow, RowControls, RowName } from '../../ui/rows.ts';
import { DeleteApp } from '../settings/DeleteApp.ts';
import { NewApp } from './NewApp.ts';

export const AppSort = Schema.Literals(['deployed', 'name', 'cost']);
export type AppSort = typeof AppSort.Type;

/** An org's apps as they were last listed, by name, so the next load holds a place for each. */
const Shown = Schema.Array(Schema.Struct({ org: Schema.String, apps: Schema.Finite }));
type Shown = typeof Shown.Type;

const listMemory = stageMemory('apps-list', Shown);
const RememberList = Command.make(
  'RememberAppsList',
  { args: { key: Schema.String, shown: Shown } },
  ({ key, shown }) => listMemory.write(key, shown),
);

/** Every org's apps, under a name no org can have. */
const EVERY = ':all';

const AppListMessage = UiSchema.TaggedEnum({
  /** The apps answered: the list's shape is remembered. */
  ReadApps: {},
  PickedAction: { app: Schema.String, action: Schema.String },
  ClosedDelete: {},
  Deleted: {},
  ClickedClear: {},
});
type Msg = typeof AppListMessage.Type;
type H = Html.H<Msg>;

export const AppListEvents = UiSchema.TaggedEnum({ RequestedClear: {} });

export const AppList = Html.component({
  name: 'AppList',
  props: Schema.Struct({
    route: AppRoute.subset(['Apps', 'Org']),
    /** The one org whose apps are listed. */
    org: Schema.optional(Schema.String),
    /** What's typed to narrow them. */
    q: Schema.String,
    sort: AppSort,
    view: Schema.Literals(['grid', 'list']),
    /** How many apps to hold places for while they're first read, where that's known. */
    expected: Schema.optional(Schema.Finite),
    /** Under their orgs' names; off on an org's own page. */
    grouped: Schema.Boolean,
  }),
  model: Schema.Struct({
    remembered: Schema.NullOr(Shown),
    /** The app its menu asked to delete: kept once the review closes, which it does at its own pace. */
    deleting: Schema.NullOr(Schema.String),
    asking: Schema.Boolean,
  }),
  message: AppListMessage,
  events: AppListEvents,
  // Optional only for `Router.prefetch` (`ConsoleProvider`): its walk renders this view without them.
  reads: { prefs: { owner: ConsoleKey, optional: true } },
  restore: false,
  queries: {
    apps: { query: ListApps, args: () => ({}), onChange: () => AppListMessage.ReadApps() },
    days: {
      queryMany: GetView,
      args: ({ props, queries, reads }) =>
        AsyncResult.isSuccess(queries.apps)
          ? queries.apps.value
              .filter((s) => s.health !== null && (props.org === undefined || s.app.org === props.org))
              .map((s) => ({
                app: AppName.make(s.app.name),
                stage: PROD,
                window: windowArgs(DAY, reads.prefs?.refreshMs ?? 0),
                res: DAY_RES,
                queries: [STATUS_QUERY, HISTOGRAM_QUERY],
              }))
          : [],
    },
  },
}).make({
  init: ({ props }) => ({
    remembered: listMemory.read(props.org ?? EVERY),
    deleting: null,
    asking: false,
  }),
  update: {
    ReadApps: ($) => {
      const { apps } = $.queries;
      if (!AsyncResult.isSuccess(apps)) return $.model;
      const { org } = $.props;
      const own = org === undefined ? apps.value : apps.value.filter((s) => s.app.org === org);
      const shown = orgsOf(own, org).map((group) => ({ org: group.org, apps: group.apps.length }));
      return JSON.stringify(shown) === JSON.stringify($.model.remembered)
        ? $.model
        : $.evolve({ remembered: shown }).run(
            RememberList.make({ key: org ?? EVERY, shown }).pipe(Command.asNoop),
          );
    },
    PickedAction: ($, { app, action }) =>
      action === 'delete'
        ? $.evolve({ deleting: app, asking: true })
        : $.run(
            Navigate.make({ href: settingsHref(AppName.make(app), hereOf($.props.route)) }).pipe(
              Command.asNoop,
            ),
          ),
    ClosedDelete: ($) => $.evolve({ asking: false }),
    Deleted: ($) => $.evolve({ deleting: null, asking: false }),
    ClickedClear: ($) => $.emit(AppListEvents.RequestedClear()),
  },
  view: (h, model) => {
    const { route, org, q, sort, view, grouped } = h.props;
    const { apps } = h.queries;
    const failure = failureOf(apps);
    const list = view === 'list';
    if (!AsyncResult.isSuccess(apps))
      return failure === undefined
        ? loading(h, model.remembered ?? [{ org: '', apps: h.props.expected ?? 3 }], list, grouped)
        : frame(h, [
            ErrorState(h, {
              key: 'failed',
              props: { title: 'Couldn’t load the apps', failure, waiting: apps.waiting, inline: true },
            }),
          ]);
    const every = org === undefined ? apps.value : apps.value.filter((s) => s.app.org === org);
    const days = new Map(h.queries.days.map((entry) => [entry.args.app as string, dayOf(entry.result)]));
    const needle = q.trim().toLowerCase();
    const shown = every
      .filter(
        (s) =>
          needle === '' ||
          [s.app.name, s.app.description ?? '', s.app.repo, prodHostOf(s) ?? ''].some((text) =>
            text.toLowerCase().includes(needle),
          ),
      )
      .toSorted(ORDER[sort]);
    const now = {
      here: hereOf(route),
      ago: agoFormat(h.reads.prefs?.utc === true),
      day: (s: AppSummary) => days.get(s.app.name) ?? summaryDay(s),
    };
    const groups = orgsOf(shown, org);
    return h.div.class('contents').children(
      every.length === 0
        ? frame(h, [
            EmptyState(h, {
              icon: 'layout-grid',
              title: org === undefined ? 'No apps yet' : `No apps in ${org} yet`,
              children: [NONE_BODY],
              action: [NewApp(h, { key: 'new', props: org === undefined ? {} : { org } })],
            }),
          ])
        : shown.length === 0
          ? frame(h, [
              NoMatches(h, { title: `No apps match “${q.trim()}”`, onClear: AppListMessage.ClickedClear() }),
            ])
          : list
            ? table(
                h,
                groups.map((group) =>
                  h.tbody.key(group.org).children(
                    grouped ? groupRow(h, group.org, group.apps.length, now.here) : null,
                    group.apps.map((s) => appRow(h, s, now)),
                  ),
                ),
              )
            : h.div.class('app-groups').children(
                groups.map((group) =>
                  h.section
                    .key(group.org)
                    .class('app-group')
                    .attr('aria-label', group.org)
                    .children(
                      grouped
                        ? h.div
                            .class('app-group-head')
                            .children(orgHead(h, group.org, group.apps.length, now.here))
                        : null,
                      h.ul.class('app-cards').children(group.apps.map((s) => appCard(h, s, now))),
                    ),
                ),
              ),
      model.deleting === null
        ? null
        : DeleteApp(h, {
            key: `delete:${model.deleting}`,
            props: {
              app: AppName.make(model.deleting),
              open: model.asking,
              returnTo: menuId(model.deleting),
            },
            onEmit: {
              Closed: () => AppListMessage.ClosedDelete(),
              Deleted: () => AppListMessage.Deleted(),
            },
          }),
    );
  },
});

const PROD = StageName.make(PROD_STAGE);
const NONE_BODY = 'An app is a repository deployed here: its site, server, jobs and data.';

const deployedAt = (d: DeploymentRecord | undefined) => d?.finishedAt ?? d?.createdAt ?? '';

const ORDER: Readonly<Record<AppSort, (a: AppSummary, b: AppSummary) => number>> = {
  deployed: (a, b) =>
    deployedAt(b.liveDeployment).localeCompare(deployedAt(a.liveDeployment)) || byName(a, b),
  name: byName,
  cost: (a, b) => (b.costMonthToDateUsd ?? 0) - (a.costMonthToDateUsd ?? 0) || byName(a, b),
};

/** Apps under their orgs, by name; one group for the one org a list is of. */
const orgsOf = (apps: ReadonlyArray<AppSummary>, org: string | undefined) =>
  org !== undefined
    ? [{ org, apps }]
    : groupByOrg(apps).flatMap((group) =>
        group.apps.length === 0 ? [] : [{ org: group.org ?? group.apps[0]!.app.org, apps: group.apps }],
      );

/** Prod over the last 24 hours. */
interface Day {
  /** Absent while it's read. */
  readonly requests: number | undefined;
  readonly trend: ReadonlyArray<number>;
}

const requestsOf = (s: SeriesResponse): ReadonlyArray<number> =>
  s.timestamps.map((_, i) => s.series.reduce((n, line) => n + (line.values[i] ?? 0), 0));

const dayOf = (
  result: AsyncResult.AsyncResult<
    { readonly responses: ReadonlyArray<SeriesResponse>; readonly at: number },
    unknown
  >,
): Day | undefined => {
  if (AsyncResult.isFailure(result)) return undefined;
  if (!AsyncResult.isSuccess(result)) return { requests: undefined, trend: [] };
  const [status] = result.value.responses;
  if (status === undefined) return undefined;
  const requests = requestsOf(status);
  return {
    requests: requests.reduce((n, v) => n + v, 0),
    // The bucket still counting would end every trend in a dip that isn't one.
    trend: settled(
      requests,
      status.timestamps.map((at) => Date.parse(at)),
      QUERY_RESOLUTION_MS[status.res],
      result.value.at,
    ),
  };
};

/** The day by the summary's own hours, for one whose read failed. */
const summaryDay = (s: AppSummary): Day => ({
  requests: (s.traffic ?? []).reduce((n, v) => n + v, 0),
  trend: s.traffic ?? [],
});

/** What's up with an app, in a few words: that it's being deleted, else prod down, else its open issues. */
export const troubleOf = (
  s: AppSummary,
): { readonly tone: Tone | 'pending'; readonly text: string } | undefined => {
  const deletion = deletionOf(s);
  if (deletion !== undefined)
    return deletion.stuck.length === 0
      ? { tone: 'pending', text: 'Deleting' }
      : { tone: 'bad', text: 'Not deleted' };
  const open = s.issues?.open ?? 0;
  const issues = counted(open, 'issue');
  if (s.health?.up === false) return { tone: 'bad', text: open === 0 ? 'Down' : `Down · ${issues}` };
  if (open === 0) return undefined;
  return { tone: (s.issues?.firing ?? 0) > 0 ? 'bad' : 'warn', text: issues };
};

interface Now {
  readonly here: ReturnType<typeof hereOf>;
  readonly ago: (iso: string) => string;
  readonly day: (s: AppSummary) => Day;
}

/** An app's own page; one that never deployed starts at its first deployment. */
const homeHref = (s: AppSummary, here: Now['here']) =>
  pageHref(AppName.make(s.app.name), stagesUp(s).length === 0 ? 'Deployments' : 'Overview', {
    time: here.time,
  });

const menuId = (app: string) => `app-menu-${app}`;

const menu = (h: H, s: AppSummary) =>
  RowControls(h, [
    MenuButton(h, {
      key: `menu:${s.app.name}`,
      props: {
        id: menuId(s.app.name),
        look: 'icon',
        size: 's',
        icon: 'ellipsis',
        label: `More for ${s.app.name}`,
        align: 'end',
        entries: [
          { value: 'settings', label: 'Settings', icon: 'settings' },
          // Nothing to ask for while it's going; asked again when a stage couldn't be destroyed.
          ...(deletionOf(s)?.stuck.length === 0
            ? []
            : [
                {
                  value: 'delete',
                  label: 'Delete app',
                  icon: 'trash',
                  danger: true,
                  separated: true,
                } as const,
              ]),
        ],
      },
      onEmit: { Picked: ({ value }) => AppListMessage.PickedAction({ app: s.app.name, action: value }) },
    }),
  ]);

const lock = (h: H, s: AppSummary) =>
  isProtected(s.app, PROD_STAGE)
    ? h.span
        .class('app-lock')
        .attr('title', 'prod is protected')
        .children(Icon(h, 'lock', 's'), h.span.class('sr-only').children('prod is protected'))
    : null;

const trouble = (h: H, s: AppSummary) => {
  const wrong = troubleOf(s);
  return wrong === undefined ? null : Status(h, wrong.tone, wrong.text);
};

const trendTitle = (day: Day) =>
  `Requests, last 24 hours. Its own scale: the top is ${fmtNum(Math.max(0, ...day.trend))} in 30 minutes`;

const appCard = (h: H, s: AppSummary, { here, ago, day: dayFor }: Now) => {
  const live = s.liveDeployment;
  const previews = stagesUp(s).filter((stage) => stage.stage !== PROD_STAGE).length;
  const deployed = stagesUp(s).length > 0;
  const day = dayFor(s);
  return LinkItem(h)
    .key(s.app.name)
    .class('card app-card')
    .children(
      h.div
        .class('app-card-top')
        .children(
          AppMark(h, s.app.name, 'l'),
          h.div
            .class('app-id')
            .children(
              h.div
                .class('app-name')
                .children(RowName(h, homeHref(s, here)).children(s.app.name), lock(h, s)),
              h.div.class('app-host').children(prodHostOf(s) ?? s.app.repo),
            ),
          trouble(h, s),
          menu(h, s),
        ),
      h.div
        .class('app-card-figure')
        .children(
          !deployed
            ? h.span.children('No requests yet')
            : [
                h.b.children(day.requests === undefined ? SkeletonText(h, '43.5K') : fmtNum(day.requests)),
                h.span.children('requests · 24h'),
              ],
        ),
      deployed
        ? h.div
            .class('app-card-trend')
            .attr('title', trendTitle(day))
            .children(
              day.requests === undefined
                ? Skeleton(h, 'h-8 w-full')
                : Sparkline(h, day.trend, {
                    width: 300,
                    height: 32,
                    color: 'var(--data-strong)',
                    fluid: true,
                    line: true,
                  }),
            )
        : h.div.class('app-card-trend').attr('data-none', ''),
      h.div
        .class('app-card-live')
        .children(
          live === undefined
            ? h.span.class('t-secondary').children(deployed ? 'Not on prod yet' : 'No deployments yet')
            : [
                h.span.class('mono').children(shortId(live.id)),
                h.span.class('truncate').attr('title', deploymentTitle(live)).children(deploymentTitle(live)),
              ],
        ),
      h.div
        .class('app-card-foot')
        .children(
          h.span
            .class('truncate')
            .children(
              [
                live === undefined ? `Created ${ago(s.app.createdAt)}` : `Deployed ${ago(deployedAt(live))}`,
                previews === 0 ? '' : counted(previews, 'preview'),
              ]
                .filter(Boolean)
                .join(' · '),
            ),
          deployed
            ? h.span
                .class('app-card-cost')
                .children(h.b.children(fmtUsd(s.costMonthToDateUsd)), ` in ${monthName(Date.now())}`)
            : h.span.class('app-card-cost').children(h.b.children('Deploy'), Icon(h, 'arrow-right', 's')),
        ),
    );
};

const COLUMNS = 6;

const frame = <C extends View.Children<Msg>>(h: H, children: C) =>
  h.div.class('table-frame').children(children);

const table = <C extends View.Children<Msg>>(h: H, groups: C) =>
  h.div
    .class('table-frame apps')
    .children(
      h.table
        .class('tbl apps-table')
        .children(
          h.thead.children(
            h.tr.children(
              h.th.attr('scope', 'col').children('App'),
              h.th.attr('scope', 'col').children('Live deployment'),
              h.th.attrs({ scope: 'col', 'data-cell': 'trend' }).children(h.span.children('Requests · 24h')),
              h.th.attr('scope', 'col').children('Issues'),
              h.th
                .attrs({ scope: 'col', 'data-numeric': '' })
                .children(`Cost · ${monthName(Date.now(), 'short')}`),
              h.th.attr('scope', 'col').children(h.span.class('sr-only').children('Actions')),
            ),
          ),
          groups,
        ),
    );

const orgHead = (h: H, org: string, count: number, here: Now['here']) => [
  OrgMark(h, org),
  h.a.class('app-org').attr('href', orgHref(here, org)).children(org),
  h.span.children(counted(count, 'app')),
];

const groupRow = (h: H, org: string, count: number, here: Now['here']) =>
  h.tr
    .key('org')
    .class('apps-org')
    .children(
      h.th
        .attrs({ colspan: String(COLUMNS), scope: 'rowgroup' })
        .children(h.span.class('app-group-head').children(orgHead(h, org, count, here))),
    );

const appRow = (h: H, s: AppSummary, { here, ago, day: dayFor }: Now) => {
  const live = s.liveDeployment;
  const deployed = stagesUp(s).length > 0;
  const day = dayFor(s);
  return LinkRow(h)
    .key(s.app.name)
    .children(
      h.td
        .attr('data-cell', 'app')
        .children(
          h.div
            .class('apps-app')
            .children(
              AppMark(h, s.app.name, 'm'),
              h.div
                .class('app-id')
                .children(
                  h.div
                    .class('app-name')
                    .children(RowName(h, homeHref(s, here)).children(s.app.name), lock(h, s)),
                  h.div.class('app-host').children(prodHostOf(s) ?? s.app.repo),
                ),
            ),
        ),
      h.td
        .attr('data-cell', 'live')
        .children(
          live === undefined
            ? h.span.class('t-secondary').children(deployed ? 'Not on prod yet' : 'No deployments yet')
            : [
                h.div.class('truncate').attr('title', deploymentTitle(live)).children(deploymentTitle(live)),
                h.div
                  .class('app-host')
                  .children(`${ago(deployedAt(live))} · `, h.span.class('mono').children(shortId(live.id))),
              ],
        ),
      h.td.attr('data-cell', 'trend').children(
        !deployed
          ? null
          : h.div
              .class('apps-trend')
              .attr('title', trendTitle(day))
              .children(
                day.requests === undefined
                  ? Skeleton(h, 'h-6 w-30')
                  : Sparkline(h, day.trend, {
                      width: 120,
                      height: 24,
                      color: 'var(--data-strong)',
                      line: true,
                    }),
                h.span.children(day.requests === undefined ? SkeletonText(h, '43.5K') : fmtNum(day.requests)),
              ),
      ),
      h.td
        .attr('data-cell', 'issues')
        .children(trouble(h, s) ?? h.span.class('t-secondary').children('None')),
      h.td
        .attrs({ 'data-cell': 'cost', 'data-numeric': '' })
        .children(deployed ? fmtUsd(s.costMonthToDateUsd) : '—'),
      h.td.attr('data-cell', 'menu').children(menu(h, s)),
    );
};

/** The list while the apps are read: `groups` of as many. */
const loading = (h: H, groups: Shown, list: boolean, grouped: boolean) => {
  if (groups.every((group) => group.apps === 0))
    return frame(h, [EmptyLoading(h, { body: NONE_BODY, action: true })]);
  const head = (org: string, count: number) => [
    org === '' ? Skeleton(h, 'size-4.5 rounded-md') : OrgMark(h, org),
    h.span.children(SkeletonText(h, org === '' ? 'kestrel' : org)),
    h.span.children(SkeletonText(h, `${count} apps`)),
  ];
  const rows = (count: number) => Array.from({ length: count }, (_, i) => i);
  return list
    ? table(
        h,
        groups.map((group) =>
          h.tbody.key(group.org).children(
            grouped
              ? h.tr
                  .class('apps-org')
                  .children(
                    h.th
                      .attrs({ colspan: String(COLUMNS), scope: 'rowgroup' })
                      .children(h.span.class('app-group-head').children(head(group.org, group.apps))),
                  )
              : null,
            rows(group.apps).map((i) =>
              h.tr
                .key(String(i))
                .children(
                  h.td
                    .attr('data-cell', 'app')
                    .children(
                      h.div
                        .class('apps-app')
                        .children(
                          Skeleton(h, 'size-6 rounded-md'),
                          h.div
                            .class('app-id')
                            .children(
                              h.div.class('app-name').children(SkeletonText(h, 'shortlinks')),
                              h.div.class('app-host').children(SkeletonText(h, 'shortlinks.example.com')),
                            ),
                        ),
                    ),
                  h.td
                    .attr('data-cell', 'live')
                    .children(
                      h.div.children(SkeletonText(h, 'Rank exact title matches first')),
                      h.div.class('app-host').children(SkeletonText(h, '3h ago · tasgq7dp')),
                    ),
                  h.td
                    .attr('data-cell', 'trend')
                    .children(
                      h.div
                        .class('apps-trend')
                        .children(Skeleton(h, 'h-6 w-30'), h.span.children(SkeletonText(h, '43.5K'))),
                    ),
                  h.td.attr('data-cell', 'issues').children(SkeletonText(h, 'None')),
                  h.td.attrs({ 'data-cell': 'cost', 'data-numeric': '' }).children(SkeletonText(h, '$2.74')),
                  h.td.attr('data-cell', 'menu').children(Skeleton(h, 'size-7 rounded-md opacity-0')),
                ),
            ),
          ),
        ),
      ).attr('aria-busy', 'true')
    : h.div
        .class('app-groups')
        .attr('aria-busy', 'true')
        .children(
          groups.map((group) =>
            h.div
              .key(group.org)
              .class('app-group')
              .children(
                grouped ? h.div.class('app-group-head').children(head(group.org, group.apps)) : null,
                h.div.class('app-cards').children(
                  rows(group.apps).map((i) =>
                    h.div
                      .key(String(i))
                      .class('card app-card')
                      .children(
                        h.div
                          .class('app-card-top')
                          .children(
                            Skeleton(h, 'size-9 rounded-lg'),
                            h.div
                              .class('app-id')
                              .children(
                                h.div.class('app-name').children(SkeletonText(h, 'atlas')),
                                h.div.class('app-host').children(SkeletonText(h, 'atlas.example.com')),
                              ),
                          ),
                        h.div
                          .class('app-card-figure')
                          .children(
                            h.b.children(SkeletonText(h, '43.5K')),
                            h.span.children(SkeletonText(h, 'requests · 24h')),
                          ),
                        h.div.class('app-card-trend').children(Skeleton(h, 'h-8 w-full')),
                        h.div
                          .class('app-card-live')
                          .children(SkeletonText(h, 'tasgq7dp Rank exact title matches first')),
                        h.div
                          .class('app-card-foot')
                          .children(
                            SkeletonText(h, 'Deployed 3h ago'),
                            h.span.class('app-card-cost').children(SkeletonText(h, '$2.74 in December')),
                          ),
                      ),
                  ),
                ),
              ),
          ),
        );
};
