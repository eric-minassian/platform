/**
 * The platform as a whole, for admins: how much is live, what the account
 * costs and how much of that is the shared platform, the edge's per-client
 * floor, and who the members are under which limits.
 */
import { useAtomValue } from '@effect/atom-react';
import {
  type AdminOverview,
  type EdgeFloorResponse,
  type EdgeFloorSample,
  QUERY_RESOLUTION_MS,
} from '@ericminassian/platform-core';
import type { ReactElement, ReactNode } from 'react';
import { ApiClient, fresh, timeToLive } from '../client.ts';
import { ChartSkeleton, LEGEND_SLOT_PX } from '../components/charts/frame.tsx';
import { type CostSeries, DailyCostChart } from '../components/cost/daily-cost-chart.tsx';
import { columns, DataTable } from '../components/data-table.tsx';
import {
  Loaded,
  Loading,
  LoadError,
  Mono,
  PageHeader,
  Panel,
  Section,
  Stat,
  Stats,
  StatsError,
  StatsLoading,
  StatusPill,
} from '../components/page.tsx';
import { type PointSeries, PointsChart } from '../components/points/points-chart.tsx';
import { fmtDateTime, fmtNum, fmtPct, fmtUsd, relTime } from '../format.ts';

const overviewAtom = fresh(ApiClient.query('admin', 'overview', { timeToLive }), { staleTime: '5 minutes' });
// The floor's state changes within a minute of the edge getting busy.
const edgeAtom = fresh(ApiClient.query('admin', 'edge', { query: { range: '24h' }, timeToLive }), {
  every: '60 seconds',
});

export function PlatformPage(): ReactElement {
  const result = useAtomValue(overviewAtom);
  return (
    <>
      <PageHeader title="Platform" description="Every app, the account's cost, the edge and the members." />
      <Loaded
        result={result}
        loading={<Sections />}
        // One read has the figures, the cost, the limits and the members: each marks its own gap,
        // under its own title, and the edge floor (a read of its own) still shows.
        renderFailure={(error) => <Sections failure={{ error }} />}
      >
        {(o) => <Overview overview={o} />}
      </Loaded>
    </>
  );
}

const ACCOUNT_COST_TITLE = 'Account cost per day';

/** The page's sections in their frames, while the overview loads or once it failed. */
function Sections({ failure }: { failure?: { error: unknown } }) {
  const gap = failure && <LoadError error={failure.error} className="py-6" />;
  return (
    <div className="flex flex-col gap-5">
      {failure ? <StatsError error={failure.error} /> : <StatsLoading count={5} />}
      <Panel title={ACCOUNT_COST_TITLE}>
        {/* `DailyCostChart`'s default height, and its legend. */}
        {gap ?? <ChartSkeleton height={200 + LEGEND_SLOT_PX} />}
      </Panel>
      <EdgeFloor />
      <LimitsFrame>{failure ? <StatsError error={failure.error} /> : <StatsLoading count={3} />}</LimitsFrame>
      <Panel flush title="Members">
        {gap ?? <Loading rows={3} />}
      </Panel>
    </div>
  );
}

function Overview({ overview: o }: { overview: AdminOverview }) {
  return (
    <div className="flex flex-col gap-5">
      <Stats>
        <Stat
          label="Apps"
          value={fmtNum(o.apps)}
          note={`${fmtNum(o.members.length)} ${o.members.length === 1 ? 'member' : 'members'}`}
        />
        <Stat
          label="Live stages"
          value={fmtNum(o.stages)}
          note={`including ${fmtNum(o.previews)} ${o.previews === 1 ? 'preview' : 'previews'}`}
        />
        <Stat
          label="Down"
          value={fmtNum(o.down.length)}
          tone={o.down.length ? 'bad' : undefined}
          note={o.down.length ? o.down.join(', ') : 'every uptime check passing'}
        />
        <Stat
          label="Account, month to date"
          value={fmtUsd(o.cost.total?.monthToDateUsd)}
          note={o.cost.total ? 'Cost Explorer, refreshed daily' : 'not available'}
        />
        <Stat
          label="Platform, month to date"
          value={fmtUsd(o.cost.shared?.monthToDateUsd)}
          note="untagged shared resources"
        />
      </Stats>
      <AccountCost overview={o} />
      <EdgeFloor />
      <Limits limits={o.limits} />
      <Members overview={o} />
    </div>
  );
}

/**
 * The account's daily cost, split into the shared platform (router, tables,
 * buckets: everything not tagged to an app) and the rest, which add up to
 * the account's total.
 */
function AccountCost({ overview: o }: { overview: AdminOverview }) {
  const total = o.cost.total;
  if (!total) return null;
  const shared = new Map((o.cost.shared?.days ?? []).map((d) => [d.date, d.usd]));
  const series: CostSeries[] = o.cost.shared
    ? [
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
      ]
    : [{ key: 'total', label: 'Account', color: 'var(--chart-1)', days: total.days }];
  return (
    <Panel title={ACCOUNT_COST_TITLE} description={`Last ${total.days.length} days, UTC`}>
      <DailyCostChart series={series} ariaLabel="Account cost per day" />
    </Panel>
  );
}

const EDGE_SERIES: readonly PointSeries<'allowed' | 'blocked'>[] = [
  { key: 'allowed', label: 'Allowed', color: 'var(--chart-1)' },
  { key: 'blocked', label: 'Blocked', color: 'var(--s4xx)' },
];

/** Requests a minute, the unit the floor's threshold is in: an hour's or a day's points are averaged. */
function perMinute(e: EdgeFloorResponse) {
  const minutes = QUERY_RESOLUTION_MS[e.res] / 60_000;
  return e.points.map((p) => ({ ts: p.ts, allowed: p.allowed / minutes, blocked: p.blocked / minutes }));
}

const fmtRate = (v: number) => fmtNum(Math.round(v));

/**
 * The edge's per-client request floor, for every app: whether it's on (it is
 * only while the whole edge is busy), and over the last 24 hours how many
 * requests it blocked and when. While it's on, a sample of whom it blocked on
 * which host (WAF samples a share of requests, from the last three hours).
 */
function EdgeFloor() {
  const result = useAtomValue(edgeAtom);
  return (
    <Loaded
      result={result}
      loading={
        <Panel title="Edge floor">
          <Loading className="h-48" />
        </Panel>
      }
      renderFailure={(error) => (
        <Panel title="Edge floor">
          <LoadError error={error} className="py-6" />
        </Panel>
      )}
    >
      {(e) => <EdgeFloorBody edge={e} />}
    </Loaded>
  );
}

function EdgeFloorBody({ edge: e }: { edge: EdgeFloorResponse }) {
  const { on, since, why } = e.state;
  if (!e.enabled && !on) {
    return (
      <Panel title="Edge floor" actions={<StatusPill tone="muted">Not set up</StatusPill>}>
        <p className="text-sm text-muted-foreground">
          Set <Mono>limits.edgeRequestsPerMinute</Mono> and <Mono>limits.edgeFloorAt</Mono> in{' '}
          <Mono>platform.config.ts</Mono> and deploy the platform to block floods at the edge.
        </p>
      </Panel>
    );
  }
  const seen = e.totals.blocked + e.totals.allowed;
  return (
    <Panel
      title="Edge floor"
      description="Per-client request limit at the edge, on only while the whole edge is busy"
      actions={<StatusPill tone={on ? 'warn' : 'muted'}>{on ? 'On' : 'Off'}</StatusPill>}
      bodyClassName="flex flex-col gap-4"
    >
      {/* Edge to edge between hairlines: a box inside the card would be a card in a card. */}
      <Stats className="-mx-5 rounded-none border-x-0">
        <Stat
          label="Turns on at"
          value={e.threshold === undefined ? '—' : fmtNum(e.threshold)}
          note={on && since ? `on since ${fmtDateTime(since)}` : 'requests a minute, whole edge'}
        />
        <Stat
          label="Limit"
          value={e.limit === undefined ? '—' : e.limit.toLocaleString('en')}
          note="requests per client per app per minute"
        />
        <Stat
          label="Blocked, 24h"
          value={fmtNum(e.totals.blocked)}
          tone={e.totals.blocked ? 'warn' : undefined}
          note={seen ? `${fmtPct(e.totals.blocked / seen)} of requests seen` : 'nothing seen'}
        />
        <Stat label="Allowed, 24h" value={fmtNum(e.totals.allowed)} note="requests the web ACL let through" />
      </Stats>
      {why && since && (
        <p className="text-sm text-muted-foreground">
          {on ? 'Turned on' : 'Turned off'} {relTime(since)}: {why}.
        </p>
      )}
      {seen > 0 ? (
        <div className="flex flex-col gap-2">
          <p className="text-[13px] text-muted-foreground">
            Requests a minute across the edge,{' '}
            {e.res === '1m'
              ? 'the busiest minute of each bar'
              : `averaged over each ${e.res === '1h' ? 'hour' : 'day'}`}
          </p>
          <PointsChart
            points={perMinute(e)}
            res={e.res}
            series={EDGE_SERIES}
            kind="bar"
            format={fmtRate}
            height={180}
            merge="peak"
            threshold={e.threshold === undefined ? undefined : { value: e.threshold, label: 'Turns on at' }}
            ariaLabel="Requests a minute the edge floor allowed and blocked"
          />
        </div>
      ) : (
        <p className="text-sm text-muted-foreground">No requests reached the floor in the last 24 hours.</p>
      )}
      {on && (
        <div className="-mx-5 border-t">
          <DataTable
            columns={sampleColumns}
            data={e.samples.slice(0, 20)}
            getRowId={(s, i) => `${s.at}:${s.client}:${s.path}:${i}`}
            dense
            empty={
              <p className="px-5 py-6 text-sm text-muted-foreground">
                Nothing blocked in the last three hours.
              </p>
            }
          />
        </div>
      )}
    </Panel>
  );
}

const sample = columns<EdgeFloorSample>();
const sampleColumns = sample.columns([
  sample.accessor('at', {
    header: 'Blocked at',
    cell: ({ getValue }) => <span className="whitespace-nowrap tabular">{fmtDateTime(getValue())}</span>,
  }),
  sample.accessor('host', { header: 'Host', cell: ({ getValue }) => <Mono>{getValue()}</Mono> }),
  sample.accessor('client', {
    header: 'Client',
    cell: ({ row }) => (
      <span className="whitespace-nowrap">
        <Mono>{row.original.client}</Mono>
        {row.original.country && <span className="pl-1.5 text-muted-foreground">{row.original.country}</span>}
      </span>
    ),
  }),
  sample.accessor((s) => `${s.method} ${s.path}`, {
    id: 'request',
    header: 'Request',
    cell: ({ getValue }) => <Mono className="break-all">{getValue()}</Mono>,
  }),
]);

type Member = AdminOverview['members'][number];
const member = columns<Member>();
const memberColumns = member.columns([
  member.accessor('github', {
    header: 'GitHub',
    cell: ({ getValue }) => (
      <a
        href={`https://github.com/${getValue()}`}
        target="_blank"
        rel="noreferrer"
        className="rounded-sm font-medium outline-hidden hover:underline focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-solid"
      >
        @{getValue()}
      </a>
    ),
  }),
  member.accessor('role', {
    header: 'Role',
    cell: ({ getValue }) => (
      <StatusPill tone={getValue() === 'admin' ? 'info' : 'muted'}>
        {getValue() === 'admin' ? 'Admin' : 'Member'}
      </StatusPill>
    ),
  }),
]);

function Members({ overview: o }: { overview: AdminOverview }) {
  return (
    <Panel
      flush
      title="Members"
      description={`${o.members.length} ${o.members.length === 1 ? 'member' : 'members'}`}
      footer={
        <span>
          Invite someone by adding their GitHub username to <Mono>members</Mono> in{' '}
          <Mono>platform.config.ts</Mono> and deploying the platform.
        </span>
      }
    >
      <DataTable
        columns={memberColumns}
        data={o.members}
        getRowId={(m) => m.github}
        initialSorting={[{ id: 'github', desc: false }]}
      />
    </Panel>
  );
}

function Limits({ limits: l }: { limits: AdminOverview['limits'] }) {
  // The edge's own limits are in the Edge floor card above.
  const rows: Array<[string, string, string]> = [
    ['Apps per member', fmtNum(l.appsPerMember), 'apps a member can create'],
    ['Stages per app', fmtNum(l.stagesPerApp), 'prod and previews together'],
    ['Email recipients a day', l.emailsPerDay.toLocaleString('en'), 'per stage, UTC day'],
  ];
  // Figures like the ones above, in a strip: a list beside Members left one of the two half empty.
  return (
    <LimitsFrame>
      <Stats>
        {rows.map(([label, value, note]) => (
          <Stat key={label} label={label} value={value} note={note} />
        ))}
      </Stats>
    </LimitsFrame>
  );
}

function LimitsFrame({ children }: { children: ReactNode }) {
  return (
    <Section
      title="Limits"
      description={
        <>
          Set in <Mono>platform.config.ts</Mono>
        </>
      }
    >
      {children}
    </Section>
  );
}
