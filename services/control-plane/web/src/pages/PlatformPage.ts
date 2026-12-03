/**
 * The platform as a whole, for admins: how much is live, what the account
 * costs and how much of that is the shared platform, the edge's per-client
 * floor, and who the members are under which limits.
 */
import {
  type AdminOverview,
  type EdgeFloorResponse,
  QUERY_RESOLUTION_MS,
} from '@ericminassian/platform-core';
import { Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Head } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { type ApiFailure, failureMessage, failureOf } from '#domain/errors';
import { fmtDateTime, fmtNum, fmtPct, fmtUsd, relTime } from '#domain/format';
import { type CostSeries, DailyCostChart } from '../charts/DailyCostChart.ts';
import { ChartSkeleton, LEGEND_SLOT_PX } from '../charts/Legend.ts';
import { PointsChart } from '../charts/PointsChart.ts';
import { GetAdminOverview, GetEdgeFloor } from '../queries/platform.ts';
import { AppRoute } from '../routes.ts';
import { ConsoleKey } from '../shell/ConsoleKey.ts';
import { Page } from '../ui/Page.ts';
import { PageHeader, Panel, Skeleton, Stat, StatusChip } from '../ui/parts.ts';

const PlatformRoute = AppRoute.subset(['Platform']);

const ACCOUNT_COST_TITLE = 'Account cost per day';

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

const figuresLoading = <M>(h: Html.H<M>, count: number) =>
  h.div
    .class('stats')
    .attr('aria-busy', 'true')
    .children(
      Array.from({ length: count }, (_, i) =>
        h.div
          .key(String(i))
          .class('panel stat')
          .children(Skeleton(h, 'h-4 w-20'), Skeleton(h, 'h-7 w-24'), Skeleton(h, 'h-3 w-28')),
      ),
    );

const gap = <M>(h: Html.H<M>, failure: ApiFailure | undefined, what: string) =>
  h.p
    .class('t-secondary py-4')
    .attr('role', 'alert')
    .children(failure === undefined ? `${what} couldn't be read.` : failureMessage(failure));

export const PlatformPage = Html.component({
  name: 'PlatformPage',
  props: Schema.Struct({ route: PlatformRoute }),
  model: Schema.Null,
  message: Schema.Never,
  reads: { prefs: ConsoleKey },
  queries: {
    overview: { query: GetAdminOverview, args: () => ({}) },
    edge: { query: GetEdgeFloor, args: () => ({}) },
  },
}).make({
  init: () => null,
  update: ($) => $.model,
  head: () => [Head.title('Platform')],
  view: (h) => {
    const result = h.queries.overview;
    const o = AsyncResult.isSuccess(result) ? result.value : undefined;
    // One read has the figures, the cost, the limits and the members: each marks its own gap, under
    // its own title, and the edge floor (a read of its own) still shows.
    const failure = o === undefined && AsyncResult.isFailure(result) ? failureOf(result) : undefined;
    const failed = o === undefined && AsyncResult.isFailure(result);
    return Page(h, {
      children: [
        PageHeader(h, {
          title: 'Platform',
          description: "Every app, the account's cost, the edge and the members.",
        }),
        o === undefined
          ? failed
            ? Panel(h, { label: 'Figures', children: [gap(h, failure, 'The platform')] })
            : figuresLoading(h, 5)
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
          ? Panel(h, {
              title: ACCOUNT_COST_TITLE,
              children: [failed ? gap(h, failure, 'The cost') : ChartSkeleton(h, 200 + LEGEND_SLOT_PX)],
            })
          : accountCost(h, o),
        edgeFloor(h, h.queries.edge, h.reads.prefs.utc),
        h.section
          .class('grid gap-3')
          .attr('aria-label', 'Limits')
          .children(
            h.header
              .class('grid gap-0.5')
              .children(
                h.h2.class('t-heading-m').children('Limits'),
                h.p.class('t-secondary').children('Set in ', code(h, 'platform.config.ts')),
              ),
            o === undefined
              ? failed
                ? Panel(h, { label: 'Limits', children: [gap(h, failure, 'The limits')] })
                : figuresLoading(h, 3)
              : figures(h, [
                  {
                    label: 'Apps per member',
                    value: fmtNum(o.limits.appsPerMember),
                    note: 'apps a member can create',
                  },
                  {
                    label: 'Stages per app',
                    value: fmtNum(o.limits.stagesPerApp),
                    note: 'prod and previews together',
                  },
                  {
                    label: 'Email recipients a day',
                    value: o.limits.emailsPerDay.toLocaleString('en'),
                    note: 'per stage, UTC day',
                  },
                ]),
          ),
        Panel(h, {
          title: 'Members',
          description:
            o === undefined
              ? undefined
              : `${o.members.length} ${o.members.length === 1 ? 'member' : 'members'}`,
          flush: true,
          children: [
            o === undefined
              ? failed
                ? h.div.class('px-4').children(gap(h, failure, 'The members'))
                : h.div
                    .class('grid gap-3 p-4')
                    .attr('aria-busy', 'true')
                    .children(Skeleton(h, 'h-8 w-full'), Skeleton(h, 'h-8 w-full'))
              : h.table
                  .class('tbl')
                  .attr('aria-label', 'Members')
                  .children(
                    h.thead.children(
                      h.tr.children(
                        h.th.attr('scope', 'col').children('GitHub'),
                        h.th.attr('scope', 'col').children('Role'),
                      ),
                    ),
                    h.tbody.children(
                      o.members
                        .toSorted((a, b) => a.github.localeCompare(b.github))
                        .map((m) =>
                          h.tr.key(m.github).children(
                            h.td.children(
                              h.a
                                .class('link font-medium')
                                .attrs({
                                  href: `https://github.com/${m.github}`,
                                  target: '_blank',
                                  rel: 'noreferrer',
                                  'data-plain': '',
                                })
                                .children(`@${m.github}`),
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
  return Panel(h, {
    title: ACCOUNT_COST_TITLE,
    description: `Last ${total.days.length} days, UTC`,
    children: [DailyCostChart(h, { series, ariaLabel: 'Account cost per day' })],
  });
};

/** Requests a minute, the unit the floor's threshold is in: an hour's or a day's points are averaged. */
const perMinute = (e: EdgeFloorResponse) => {
  const minutes = QUERY_RESOLUTION_MS[e.res] / 60_000;
  return e.points.map((p) => ({ ts: p.ts, allowed: p.allowed / minutes, blocked: p.blocked / minutes }));
};

/**
 * The edge's per-client request floor, for every app: whether it's on (it is only while the whole
 * edge is busy), and over the last 24 hours how many requests it blocked and when. While it's on, a
 * sample of whom it blocked on which host (WAF samples a share of requests, from the last three hours).
 */
const edgeFloor = <M>(
  h: Html.H<M>,
  result: AsyncResult.AsyncResult<EdgeFloorResponse, ApiFailure>,
  utc: boolean,
) => {
  if (AsyncResult.isInitial(result))
    return Panel(h, { title: 'Edge floor', children: [Skeleton(h, 'h-48 w-full')] });
  if (!AsyncResult.isSuccess(result))
    return Panel(h, { title: 'Edge floor', children: [gap(h, failureOf(result), 'The edge floor')] });
  const e = result.value;
  const { on, since, why } = e.state;
  if (!e.enabled && !on) {
    return Panel(h, {
      title: 'Edge floor',
      actions: [StatusChip(h, 'muted', 'Not set up')],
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
  const points = perMinute(e);
  const starts = points.map((p) => Date.parse(p.ts));
  const step = QUERY_RESOLUTION_MS[e.res];
  const now = (starts.at(-1) ?? 0) + step;
  return Panel(h, {
    title: 'Edge floor',
    description: 'Per-client request limit at the edge, on only while the whole edge is busy',
    actions: [StatusChip(h, on ? 'warn' : 'muted', on ? 'On' : 'Off')],
    children: [
      h.div.class('grid gap-4').children(
        h.dl.class('kv edge-figures').children(
          h.div.children(
            h.dt('Turns on at'),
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
            h.dt('Limit'),
            h.dd
              .class('t-heading-m tabular')
              .children(e.limit === undefined ? '—' : e.limit.toLocaleString('en')),
            h.dd.class('t-small t-secondary').children('requests per client per app per minute'),
          ),
          h.div.children(
            h.dt('Blocked, 24h'),
            h.dd
              .class('t-heading-m tabular')
              .attr('data-tone', e.totals.blocked > 0 ? 'warn' : undefined)
              .children(fmtNum(e.totals.blocked)),
            h.dd
              .class('t-small t-secondary')
              .children(seen > 0 ? `${fmtPct(e.totals.blocked / seen)} of requests seen` : 'nothing seen'),
          ),
          h.div.children(
            h.dt('Allowed, 24h'),
            h.dd.class('t-heading-m tabular').children(fmtNum(e.totals.allowed)),
            h.dd.class('t-small t-secondary').children('requests the web ACL let through'),
          ),
        ),
        why !== undefined && since !== undefined
          ? h.p.class('t-secondary').children(`${on ? 'Turned on' : 'Turned off'} ${relTime(since)}: ${why}.`)
          : null,
        seen > 0
          ? h.div.class('grid gap-2').children(
              h.p
                .class('t-small t-secondary')
                .children(
                  `Requests a minute across the edge, ${e.res === '1m' ? 'the busiest minute of each bar' : `averaged over each ${e.res === '1h' ? 'hour' : 'day'}`}`,
                ),
              PointsChart(h, {
                points,
                res: e.res,
                series: [
                  { key: 'allowed', label: 'Allowed', color: 'var(--chart-1)' },
                  { key: 'blocked', label: 'Blocked', color: 'var(--s4xx)' },
                ],
                kind: 'bar',
                unit: 'count',
                height: 180,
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
          ? h.div.class('-mx-4 border-t border-[var(--divider-2)]').children(
              e.samples.length === 0
                ? h.p.class('t-secondary px-4 py-6').children('Nothing blocked in the last three hours.')
                : h.table
                    .class('tbl')
                    .attr('aria-label', 'Blocked requests')
                    .children(
                      h.thead.children(
                        h.tr.children(
                          h.th.attr('scope', 'col').children('Blocked at'),
                          h.th.attr('scope', 'col').children('Host'),
                          h.th.attr('scope', 'col').children('Client'),
                          h.th.attr('scope', 'col').children('Request'),
                        ),
                      ),
                      h.tbody.children(
                        e.samples
                          .slice(0, 20)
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
