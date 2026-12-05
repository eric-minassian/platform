/**
 * The platform as a whole, for admins: how much is live, what the account
 * costs and how much of that is the shared platform, the edge's per-client
 * floor, and who the members are under which limits.
 */
import {
  type AdminOverview,
  type AppSummary,
  type EdgeFloorResponse,
  QUERY_RESOLUTION_MS,
} from '@ericminassian/platform-core';
import { Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, Head, UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { type ApiFailure, failureOf } from '#domain/errors';
import { fmtDateTime, fmtNum, fmtPct, fmtUsd, relTime } from '#domain/format';
import { timeFormat } from '#domain/time';
import { type CostSeries, DailyCostChart } from '../charts/DailyCostChart.ts';
import { ChartFailed, ChartSkeleton, LEGEND_SLOT_PX } from '../charts/Legend.ts';
import { PointsChart } from '../charts/PointsChart.ts';
import { ListApps } from '../queries/apps.ts';
import { GetAdminOverview, GetEdgeFloor } from '../queries/platform.ts';
import { stageMemory } from '../queries/remembered.ts';
import { AppRoute } from '../routes.ts';
import { ConsoleKey } from '../shell/ConsoleKey.ts';
import { ErrorState, Unread, UnreadCell } from '../ui/ErrorState.ts';
import { MemberName } from '../ui/members.ts';
import { Page } from '../ui/Page.ts';
import {
  FailedRoom,
  Ghost,
  HeldRoom,
  PageHeader,
  Panel,
  Skeleton,
  SkeletonText,
  Stat,
  StatusChip,
} from '../ui/parts.ts';

const PlatformRoute = AppRoute.subset(['Platform']);

const ACCOUNT_COST_TITLE = 'Account cost per day';
/** Its description without a first day to name: a failed read's, or a chart with no days. */
const ACCOUNT_COST_ABOUT = 'Per day, UTC';
/** The cost chart's plot, which its loading frame holds with the legend's line. */
const COST_CHART_PX = 200;

const code = <M>(h: Html.H<M>, text: string) => h.code.class('mono').children(text);

/** Figures in panels, each its own card. */
const figures = <M>(
  h: Html.H<M>,
  stats: ReadonlyArray<{
    readonly label: string;
    readonly value: string;
    readonly note: string;
    readonly tone?: 'bad' | 'warn' | undefined;
  }>,
) =>
  h.div.class('stats').children(
    stats.map((s) =>
      h.div
        .key(s.label)
        .class('panel')
        .children(Stat(h, { label: s.label, value: s.value, note: s.note, tone: s.tone })),
    ),
  );

/** The figures' names, and words like their values and notes, which wrap where theirs will. */
const FIGURES_LIKE = [
  ['Apps', '4', '4 members'],
  ['Live stages', '5', 'including 1 preview'],
  ['Down', '0', 'every uptime check passing'],
  ['Account, month to date', '$2.17', 'Cost Explorer, refreshed daily'],
  ['Platform, month to date', '$0.98', 'untagged shared resources'],
] as const;

const figuresLoading = <M>(h: Html.H<M>) =>
  h.div
    .class('stats')
    .attr('aria-busy', 'true')
    .children(
      FIGURES_LIKE.map(([label, value, note]) =>
        h.div
          .key(label)
          .class('panel')
          .children(
            h.div
              .class('stat')
              .children(
                h.div.class('stat-label').children(label),
                h.div.class('stat-value').children(SkeletonText(h, value)),
                h.div.class('stat-note').children(SkeletonText(h, note)),
              ),
          ),
      ),
    );

/** The limits, what each means, and a value like theirs while they're read. */
const LIMITS = [
  {
    label: 'Apps per member',
    note: 'Apps a member can create',
    value: (l: AdminOverview['limits']) => fmtNum(l.appsPerMember),
    like: '20',
  },
  {
    label: 'Stages per app',
    note: 'Prod and previews together',
    value: (l: AdminOverview['limits']) => fmtNum(l.stagesPerApp),
    like: '5',
  },
  {
    label: 'Email recipients a day',
    note: 'Per stage, UTC day',
    value: (l: AdminOverview['limits']) => l.emailsPerDay.toLocaleString('en'),
    like: '2,000',
  },
] as const;

/** A member's row while they're read: a photo, a login, a role's chip, at their sizes. */
const memberLoading = <M>(h: Html.H<M>, i: number) =>
  h.tr
    .key(`loading:${i}`)
    .attr('aria-hidden', 'true')
    .children(
      h.td.children(
        h.span
          .class('inline-flex align-middle')
          .children(
            h.span
              .class('member-name')
              .children(
                Skeleton(h, 'size-6 rounded-full'),
                SkeletonText(h, ['someone', 'a-member', 'another-one'][i % 3] ?? 'someone'),
              ),
          ),
      ),
      h.td.children(Ghost(h, 'rounded-full', [StatusChip(h, 'muted', 'Member')])),
    );

/** Members listed at most while they're read: the table's room, not a guess at a long list. */
const MEMBERS_SHOWN = 12;

/**
 * How many members to hold rows for on a first visit: as many as own the apps in the apps list (the
 * navigation's read, usually in already), each of whom is a member; else two.
 */
const membersLikely = (apps: AsyncResult.AsyncResult<ReadonlyArray<AppSummary>, ApiFailure>) =>
  AsyncResult.isSuccess(apps) && apps.value.length > 0
    ? new Set(apps.value.flatMap((a) => a.app.owners)).size || 2
    : 2;

/**
 * The room the members' card took while they're read, px, for its failed read's row: its count's
 * line in the header (a failed read has no count), the table's head and a row each (`memberLoading`).
 */
const membersRoom = (members: number) => {
  const px = 18 + 33 + Math.min(members, MEMBERS_SHOWN) * 41;
  return { wide: px, narrow: px };
};

/**
 * The overview's read, when it failed, named once: in the first card on screen with room to say so
 * (the cost chart, else Members), with Retry. Its figures and limits say it on their "—".
 */
const OVERVIEW_UNREAD = "Couldn't load the platform overview";

/**
 * The figures when their read failed: each card as it stands while it's read, "—" for its value
 * and its note's words unseen (they set its height), so the page holds its shape.
 */
const figuresUnread = <M>(h: Html.H<M>) =>
  h.div.class('stats').children(
    FIGURES_LIKE.map(([label, , note]) =>
      h.div
        .key(label)
        .class('panel')
        .children(
          h.div
            .class('stat')
            .children(
              h.div.class('stat-label').children(label),
              h.div.class('stat-value').children(Unread(h, OVERVIEW_UNREAD, label)),
              h.div.class('stat-note invisible').attr('aria-hidden', 'true').children(note),
            ),
        ),
    ),
  );

/** A card's read that failed, as one row: "Couldn't load the edge floor". */
const failedState = <M>(h: Html.H<M>, failure: ApiFailure | undefined, title: string) =>
  ErrorState(h, {
    key: `error:${title}`,
    props: { title, inline: true, ...(failure === undefined ? {} : { failure }) },
  });

/** What the edge floor's card showed last time, so its next load holds the room it will take. */
const EdgeShown = Schema.Struct({
  setUp: Schema.Boolean,
  on: Schema.Boolean,
  /** The line saying why it last turned on or off, in its words, which wrap where they will. */
  why: Schema.NullOr(Schema.String),
  /** The chart's caption, when requests reached it in the last day and it charts them. */
  chart: Schema.NullOr(Schema.String),
  /** The blocked requests it lists while on. */
  samples: Schema.Finite,
});
type EdgeShown = typeof EdgeShown.Type;

/** One platform per console: its key in the memory, which is kept by key. */
const EDGE_KEY = 'platform';
const edgeMemory = stageMemory('edge-floor', EdgeShown);

const RememberEdge = Command.make('RememberEdgeFloor', { args: { shown: EdgeShown } }, ({ shown }) =>
  edgeMemory.write(EDGE_KEY, shown),
);

/** The blocked requests the card lists, the latest first. */
const SAMPLES_SHOWN = 20;

/** "Turned off 13h ago: requests across the edge fell below 3,000 a minute." */
const whyLine = (e: EdgeFloorResponse) => {
  const { on, since, why } = e.state;
  return why === undefined || since === undefined
    ? null
    : `${on ? 'Turned on' : 'Turned off'} ${relTime(since)}: ${why}.`;
};

/** The chart's caption: what a bar is, by the read's resolution; none without requests to chart. */
const chartCaption = (e: EdgeFloorResponse) =>
  e.totals.blocked + e.totals.allowed === 0
    ? null
    : `Requests a minute across the edge, ${e.res === '1m' ? 'the busiest minute of each bar' : `averaged over each ${e.res === '1h' ? 'hour' : 'day'}`}`;

const edgeShownOf = (e: EdgeFloorResponse): EdgeShown => ({
  setUp: e.enabled || e.state.on,
  on: e.state.on,
  why: whyLine(e),
  chart: chartCaption(e),
  samples: Math.min(SAMPLES_SHOWN, e.samples.length),
});

/** What the overview's read showed last time, so the cards it fills hold their room next time. */
const OverviewShown = Schema.Struct({
  members: Schema.Finite,
  /** Cost Explorer had the account's cost, so its chart shows. */
  cost: Schema.Boolean,
  /** The shared platform's cost was split out, so the chart has a legend. */
  legend: Schema.Boolean,
});
type OverviewShown = typeof OverviewShown.Type;

const overviewMemory = stageMemory('platform-overview', OverviewShown);

const RememberOverview = Command.make(
  'RememberPlatformOverview',
  { args: { shown: OverviewShown } },
  ({ shown }) => overviewMemory.write(EDGE_KEY, shown),
);

const overviewShownOf = (o: AdminOverview): OverviewShown => ({
  members: o.members.length,
  cost: o.cost.total !== null,
  legend: o.cost.shared !== null,
});

const PlatformMessage = UiSchema.TaggedEnum({
  /** The edge floor answered: what its card shows is remembered. */
  ChangedEdge: {},
  /** The overview answered: the room its cards take is remembered. */
  ChangedOverview: {},
});

export const PlatformPage = Html.component({
  name: 'PlatformPage',
  props: Schema.Struct({ route: PlatformRoute }),
  model: Schema.Struct({ edge: Schema.NullOr(EdgeShown), overview: Schema.NullOr(OverviewShown) }),
  message: PlatformMessage,
  reads: { prefs: ConsoleKey },
  queries: {
    overview: {
      query: GetAdminOverview,
      args: () => ({}),
      onChange: () => PlatformMessage.ChangedOverview(),
    },
    edge: { query: GetEdgeFloor, args: () => ({}), onChange: () => PlatformMessage.ChangedEdge() },
    apps: { query: ListApps, args: () => ({}) },
  },
}).make({
  init: () => ({ edge: edgeMemory.read(EDGE_KEY), overview: overviewMemory.read(EDGE_KEY) }),
  update: {
    ChangedEdge: ($) => {
      const edge = $.queries.edge;
      if (!AsyncResult.isSuccess(edge)) return $.model;
      const shown = edgeShownOf(edge.value);
      const was = $.model.edge;
      return was !== null && (Object.keys(shown) as Array<keyof EdgeShown>).every((k) => was[k] === shown[k])
        ? $.model
        : $.evolve({ edge: shown }).run(RememberEdge.make({ shown }).pipe(Command.asNoop));
    },
    ChangedOverview: ($) => {
      const overview = $.queries.overview;
      if (!AsyncResult.isSuccess(overview)) return $.model;
      const shown = overviewShownOf(overview.value);
      const was = $.model.overview;
      return was !== null &&
        (Object.keys(shown) as Array<keyof OverviewShown>).every((k) => was[k] === shown[k])
        ? $.model
        : $.evolve({ overview: shown }).run(RememberOverview.make({ shown }).pipe(Command.asNoop));
    },
  },
  head: () => [Head.title('Platform')],
  view: (h, model) => {
    const result = h.queries.overview;
    const o = AsyncResult.isSuccess(result) ? result.value : undefined;
    // One read has the figures, the cost, the limits and the members: when it fails, the first card
    // on screen with room says so, once (the cost chart, which shows unless it had no cost last time;
    // else Members); the others keep their frames quietly, and the edge floor (a read of its own)
    // still shows.
    const failure = o === undefined && AsyncResult.isFailure(result) ? failureOf(result) : undefined;
    const failed = o === undefined && AsyncResult.isFailure(result);
    const chartSays = model.overview?.cost !== false;
    const members = model.overview?.members ?? membersLikely(h.queries.apps);
    return Page(h, {
      children: [
        PageHeader(h, {
          title: 'Platform',
          description: "Every app, the account's cost, the edge and the members.",
        }),
        o === undefined
          ? failed
            ? figuresUnread(h)
            : figuresLoading(h)
          : figures(h, [
              {
                label: 'Apps',
                value: fmtNum(o.apps),
                note: `${fmtNum(o.members.length)} ${o.members.length === 1 ? 'member' : 'members'}`,
              },
              {
                label: 'Live stages',
                value: fmtNum(o.stages),
                note: `including ${fmtNum(o.previews)} ${o.previews === 1 ? 'preview' : 'previews'}`,
              },
              {
                label: 'Down',
                value: fmtNum(o.down.length),
                tone: o.down.length > 0 ? 'bad' : undefined,
                note: o.down.length > 0 ? o.down.join(', ') : 'every uptime check passing',
              },
              {
                label: 'Account, month to date',
                value: fmtUsd(o.cost.total?.monthToDateUsd),
                note: o.cost.total === null ? 'not available' : 'Cost Explorer, refreshed daily',
              },
              {
                label: 'Platform, month to date',
                value: fmtUsd(o.cost.shared?.monthToDateUsd),
                note: 'untagged shared resources',
              },
            ]),
        o === undefined
          ? model.overview?.cost === false
            ? null
            : Panel(h, {
                title: ACCOUNT_COST_TITLE,
                // A read that failed has no first day coming: its plain words, not a shimmer that never ends.
                description: failed ? ACCOUNT_COST_ABOUT : null,
                children: [
                  failed
                    ? // The read's one message, with Retry: the figures and limits are "—", Members a quiet frame.
                      ChartFailed(h, {
                        height: COST_CHART_PX + (model.overview?.legend === false ? 0 : LEGEND_SLOT_PX),
                        title: OVERVIEW_UNREAD,
                        failure,
                      })
                    : ChartSkeleton(
                        h,
                        COST_CHART_PX + (model.overview?.legend === false ? 0 : LEGEND_SLOT_PX),
                      ),
                ],
              })
          : accountCost(h, o),
        edgeFloor(h, h.queries.edge, h.reads.prefs.utc, model.edge),
        // A section like the others: its heading and where it's set inside the card.
        Panel(h, {
          title: 'Limits',
          description: 'Set in platform.config.ts',
          flush: true,
          children: [
            h.table
              .class('tbl')
              .attrs({ 'aria-label': 'Limits', 'aria-busy': o === undefined && !failed ? 'true' : undefined })
              .children(
                h.tbody.children(
                  LIMITS.map((l) =>
                    h.tr
                      .key(l.label)
                      .children(
                        h.td.class('font-medium text-[var(--heading)]').children(l.label),
                        h.td.class('t-secondary max-sm:hidden').children(l.note),
                        h.td
                          .attr('data-numeric', '')
                          .children(
                            o !== undefined
                              ? l.value(o.limits)
                              : failed
                                ? UnreadCell(h, OVERVIEW_UNREAD)
                                : SkeletonText(h, l.like),
                          ),
                      ),
                  ),
                ),
              ),
          ],
        }),
        Panel(h, {
          title: 'Members',
          description:
            o === undefined
              ? failed
                ? undefined
                : null
              : `${o.members.length} ${o.members.length === 1 ? 'member' : 'members'}`,
          flush: true,
          children: [
            failed
              ? chartSays
                ? FailedRoom(h, membersRoom(members))
                : FailedRoom(h, membersRoom(members)).children(failedState(h, failure, OVERVIEW_UNREAD))
              : h.table
                  .class('tbl')
                  .attrs({ 'aria-label': 'Members', 'aria-busy': o === undefined ? 'true' : undefined })
                  .children(
                    h.thead.children(
                      h.tr.children(
                        h.th.attr('scope', 'col').children('GitHub'),
                        h.th.attr('scope', 'col').children('Role'),
                      ),
                    ),
                    h.tbody.children(
                      o === undefined
                        ? Array.from({ length: Math.min(members, MEMBERS_SHOWN) }, (_, i) =>
                            memberLoading(h, i),
                          )
                        : o.members
                            .toSorted((a, b) => a.github.localeCompare(b.github))
                            .map((m) =>
                              h.tr.key(m.github).children(
                                h.td.children(
                                  h.a
                                    .class('link inline-flex align-middle font-medium')
                                    .attrs({
                                      href: `https://github.com/${m.github}`,
                                      target: '_blank',
                                      rel: 'noreferrer',
                                      'data-plain': '',
                                    })
                                    .children(MemberName(h, m.github)),
                                ),
                                h.td.children(
                                  StatusChip(
                                    h,
                                    m.role === 'admin' ? 'info' : 'muted',
                                    m.role === 'admin' ? 'Admin' : 'Member',
                                  ),
                                ),
                              ),
                            ),
                    ),
                  ),
            h.footer
              .class('panel-footer t-small t-secondary')
              .children(
                'Invite someone by adding their GitHub username to ',
                code(h, 'members'),
                ' in ',
                code(h, 'platform.config.ts'),
                ' and deploying the platform.',
              ),
          ],
        }),
      ],
    });
  },
});

/** A cost day ("Oct 30"): Cost Explorer's days are UTC dates. */
const utcDay = timeFormat(true, { month: 'short', day: 'numeric' });

/**
 * The account's daily cost, split into the shared platform (router, tables, buckets: everything not
 * tagged to an app) and the rest, which add up to the account's total.
 */
const accountCost = <M>(h: Html.H<M>, o: AdminOverview) => {
  const total = o.cost.total;
  if (total === null) return null;
  const shared = new Map((o.cost.shared?.days ?? []).map((d) => [d.date, d.usd]));
  const series: ReadonlyArray<CostSeries> =
    o.cost.shared === null
      ? [{ key: 'total', label: 'Account', color: 'var(--chart-1)', days: total.days }]
      : [
          {
            key: 'shared',
            label: 'Shared platform',
            // The backdrop the apps' cost sits on: a neutral, so the apps' own share is what stands out.
            color: 'var(--chart-neutral)',
            days: total.days.map((d) => ({ date: d.date, usd: Math.min(shared.get(d.date) ?? 0, d.usd) })),
          },
          {
            key: 'rest',
            label: 'Apps and everything else',
            color: 'var(--chart-1)',
            days: total.days.map((d) => ({
              date: d.date,
              usd: Math.max(d.usd - (shared.get(d.date) ?? 0), 0),
            })),
          },
        ];
  const first = total.days[0]?.date;
  return Panel(h, {
    title: ACCOUNT_COST_TITLE,
    // Its first day, as the axis reads it: a count of days reads as arbitrary.
    description: first === undefined ? ACCOUNT_COST_ABOUT : `Since ${utcDay(`${first}T00:00:00Z`)}, UTC`,
    children: [DailyCostChart(h, { series, ariaLabel: 'Account cost per day', height: COST_CHART_PX })],
  });
};

/** Requests a minute, the unit the floor's threshold is in: an hour's or a day's points are averaged. */
const perMinute = (e: EdgeFloorResponse) => {
  const minutes = QUERY_RESOLUTION_MS[e.res] / 60_000;
  return e.points.map((p) => ({ ts: p.ts, allowed: p.allowed / minutes, blocked: p.blocked / minutes }));
};

const EDGE_ABOUT = 'Per-client request limit at the edge, on only while the whole edge is busy';
const NOT_SET_UP = 'Not set up';
const NOTHING_BLOCKED = 'Nothing blocked in the last three hours.';
/** The figures' names, and their notes' usual words (the shape each holds while it's read). */
const EDGE_FIGURES = [
  ['Turns on at', 'requests a minute, whole edge'],
  ['Limit', 'requests per client per app per minute'],
  ['Blocked, 24h', '0.5% of requests seen'],
  ['Allowed, 24h', 'requests the web ACL let through'],
] as const;
const SAMPLES_CLASS = '-mx-4 border-t border-[var(--divider-2)]';
/** The chart's plot, under which its legend keeps its line. */
const EDGE_CHART_PX = 180;

/**
 * A first visit's guess: the floor set up, off since it last turned off (in the platform's words for
 * why, which wrap as they will), and reached by requests.
 */
const EDGE_LIKELY: EdgeShown = {
  setUp: true,
  on: false,
  why: 'Turned off 3h ago: under 3,000 requests a minute across the edge for an hour.',
  chart: 'Requests a minute across the edge, the busiest minute of each bar',
  samples: 0,
};

const samplesHead = <M>(h: Html.H<M>) =>
  h.thead.children(
    h.tr.children(
      ['Blocked at', 'Host', 'Client', 'Request'].map((name) =>
        h.th.key(name).attr('scope', 'col').children(name),
      ),
    ),
  );

/**
 * The edge floor's card while it's read, as it was last time (a first visit: as it most likely is):
 * its words where they're known, shimmers in the shape of the rest, the chart's frame at its height.
 */
const edgeFloorLoading = <M>(h: Html.H<M>, like: EdgeShown) =>
  Panel(h, {
    title: 'Edge floor',
    description: like.setUp ? EDGE_ABOUT : undefined,
    actions: [
      Ghost(h, 'rounded-full', [StatusChip(h, 'muted', !like.setUp ? NOT_SET_UP : like.on ? 'On' : 'Off')]),
    ],
    children: [edgeBodyLoading(h, like)],
  });

/** The edge floor's body while it's read (`edgeFloorLoading`), and the room of its failed read's row. */
const edgeBodyLoading = <M>(h: Html.H<M>, like: EdgeShown) =>
  !like.setUp
    ? h.p
        .class('t-secondary')
        .attr('aria-busy', 'true')
        .children(
          SkeletonText(
            h,
            'Set limits.edgeRequestsPerMinute and limits.edgeFloorAt in platform.config.ts and deploy the platform to block floods at the edge.',
          ),
        )
    : h.div
        .class('grid gap-4')
        .attr('aria-busy', 'true')
        .children(
          h.dl
            .class('kv edge-figures')
            .children(
              EDGE_FIGURES.map(([label, note]) =>
                h.div
                  .key(label)
                  .children(
                    h.dt(label),
                    h.dd.class('t-heading-m tabular').children(SkeletonText(h, '1,000')),
                    h.dd.class('t-small t-secondary').children(SkeletonText(h, note)),
                  ),
              ),
            ),
          like.why === null ? null : h.p.class('t-secondary').children(SkeletonText(h, like.why)),
          like.chart !== null
            ? h.div
                .class('grid gap-2')
                .children(
                  h.p.class('t-small t-secondary').children(SkeletonText(h, like.chart)),
                  ChartSkeleton(h, EDGE_CHART_PX + LEGEND_SLOT_PX),
                )
            : h.p
                .class('t-secondary')
                .children(SkeletonText(h, 'No requests reached the floor in the last 24 hours.')),
          like.on
            ? h.div
                .class(SAMPLES_CLASS)
                .children(
                  like.samples === 0
                    ? h.p.class('t-secondary px-4 py-6').children(SkeletonText(h, NOTHING_BLOCKED))
                    : h.table
                        .class('tbl')
                        .children(
                          samplesHead(h),
                          h.tbody.children(
                            Array.from({ length: like.samples }, (_, i) =>
                              h.tr
                                .key(String(i))
                                .children(
                                  ['Dec 4, 10:42 AM', 'app.example.com', '203.0.113.7', 'GET /'].map((cell) =>
                                    h.td.key(cell).children(SkeletonText(h, cell)),
                                  ),
                                ),
                            ),
                          ),
                        ),
                )
            : null,
        );

/**
 * The edge's per-client request floor, for every app: whether it's on (it is only while the whole
 * edge is busy), and over the last 24 hours how many requests it blocked and when. While it's on, a
 * sample of whom it blocked on which host (WAF samples a share of requests, from the last three hours).
 */
const edgeFloor = <M>(
  h: Html.H<M>,
  result: AsyncResult.AsyncResult<EdgeFloorResponse, ApiFailure>,
  utc: boolean,
  remembered: EdgeShown | null,
) => {
  const like = remembered ?? EDGE_LIKELY;
  if (AsyncResult.isInitial(result)) return edgeFloorLoading(h, like);
  if (!AsyncResult.isSuccess(result))
    return Panel(h, {
      title: 'Edge floor',
      description: like.setUp ? EDGE_ABOUT : undefined,
      children: [
        HeldRoom(
          h,
          [edgeBodyLoading(h, like)],
          [failedState(h, failureOf(result), "Couldn't load the edge floor")],
        ),
      ],
    });
  const e = result.value;
  const { on, since } = e.state;
  if (!e.enabled && !on) {
    return Panel(h, {
      title: 'Edge floor',
      actions: [StatusChip(h, 'muted', NOT_SET_UP)],
      children: [
        h.p
          .class('t-secondary')
          .children(
            'Set ',
            code(h, 'limits.edgeRequestsPerMinute'),
            ' and ',
            code(h, 'limits.edgeFloorAt'),
            ' in ',
            code(h, 'platform.config.ts'),
            ' and deploy the platform to block floods at the edge.',
          ),
      ],
    });
  }
  const seen = e.totals.blocked + e.totals.allowed;
  const why = whyLine(e);
  const points = perMinute(e);
  const starts = points.map((p) => Date.parse(p.ts));
  const step = QUERY_RESOLUTION_MS[e.res];
  // Now, as the answer came (it doesn't say when it was read), not the last bucket's end: the axis
  // ends on it, and the bucket still counting is hatched.
  const now = Math.min(result.timestamp, (starts.at(-1) ?? result.timestamp) + step);
  return Panel(h, {
    title: 'Edge floor',
    description: EDGE_ABOUT,
    actions: [StatusChip(h, on ? 'warn' : 'muted', on ? 'On' : 'Off')],
    children: [
      h.div.class('grid gap-4').children(
        h.dl.class('kv edge-figures').children(
          h.div.children(
            h.dt(EDGE_FIGURES[0][0]),
            h.dd.class('t-heading-m tabular').children(e.threshold === undefined ? '—' : fmtNum(e.threshold)),
            h.dd
              .class('t-small t-secondary')
              .children(
                on && since !== undefined
                  ? `on since ${fmtDateTime(since)}`
                  : 'requests a minute, whole edge',
              ),
          ),
          h.div.children(
            h.dt(EDGE_FIGURES[1][0]),
            h.dd
              .class('t-heading-m tabular')
              .children(e.limit === undefined ? '—' : e.limit.toLocaleString('en')),
            h.dd.class('t-small t-secondary').children('requests per client per app per minute'),
          ),
          h.div.children(
            h.dt(EDGE_FIGURES[2][0]),
            h.dd
              .class('t-heading-m tabular')
              .attr('data-tone', e.totals.blocked > 0 ? 'warn' : undefined)
              .children(fmtNum(e.totals.blocked)),
            h.dd
              .class('t-small t-secondary')
              .children(seen > 0 ? `${fmtPct(e.totals.blocked / seen)} of requests seen` : 'nothing seen'),
          ),
          h.div.children(
            h.dt(EDGE_FIGURES[3][0]),
            h.dd.class('t-heading-m tabular').children(fmtNum(e.totals.allowed)),
            h.dd.class('t-small t-secondary').children('requests the web ACL let through'),
          ),
        ),
        why === null ? null : h.p.class('t-secondary').children(why),
        seen > 0
          ? h.div.class('grid gap-2').children(
              h.p.class('t-small t-secondary').children(chartCaption(e)),
              PointsChart(h, {
                points,
                res: e.res,
                series: [
                  { key: 'allowed', label: 'Allowed', color: 'var(--chart-1)' },
                  { key: 'blocked', label: 'Blocked', color: 'var(--s4xx)' },
                ],
                kind: 'bar',
                unit: 'per_minute',
                height: EDGE_CHART_PX,
                merge: 'peak',
                threshold:
                  e.threshold === undefined ? undefined : { value: e.threshold, label: 'Turns on at' },
                ariaLabel: 'Requests a minute the edge floor allowed and blocked',
                time: { range: '24h' },
                window: { from: now - 86_400_000, to: now },
                now,
                utc,
              }),
            )
          : h.p.class('t-secondary').children('No requests reached the floor in the last 24 hours.'),
        on
          ? h.div.class(SAMPLES_CLASS).children(
              e.samples.length === 0
                ? h.p.class('t-secondary px-4 py-6').children(NOTHING_BLOCKED)
                : h.table
                    .class('tbl')
                    .attr('aria-label', 'Blocked requests')
                    .children(
                      samplesHead(h),
                      h.tbody.children(
                        e.samples
                          .slice(0, SAMPLES_SHOWN)
                          .map((s, i) =>
                            h.tr
                              .key(`${s.at}:${s.client}:${s.path}:${i}`)
                              .children(
                                h.td.class('whitespace-nowrap tabular').children(fmtDateTime(s.at)),
                                h.td.class('mono').children(s.host),
                                h.td
                                  .class('whitespace-nowrap')
                                  .children(
                                    h.span.class('mono').children(s.client),
                                    s.country === undefined
                                      ? null
                                      : h.span.class('t-secondary pl-1.5').children(s.country),
                                  ),
                                h.td.class('mono break-all').children(`${s.method} ${s.path}`),
                              ),
                          ),
                      ),
                    ),
            )
          : null,
      ),
    ],
  });
};
