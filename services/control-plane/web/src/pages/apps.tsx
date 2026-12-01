/**
 * Every app at a glance, trouble first: health, traffic, errors, latency,
 * alerts, cost and last deploy, with a lock on those whose prod is protected.
 * With apps in more than one org, each app's org, and the list narrows to
 * one org (`?org=`).
 */
import { useAtomValue } from '@effect/atom-react';
import {
  type AppSummary,
  QUERY_RESOLUTION_MS,
  type QueryResolution,
  type SeriesQuery,
  type SeriesResponse,
} from '@ericminassian/platform-core';
import { Link, useNavigate } from '@tanstack/react-router';
import { Option } from 'effect';
import { AsyncResult, Atom } from 'effect/reactivity';
import { Search } from 'lucide-react';
import { type ReactNode, useMemo, useState } from 'react';
import { isProtected, ProtectedMark } from '../components/access.tsx';
import { Sparkline, settled } from '../components/charts/sparkline.tsx';
import { columns, DataTable } from '../components/data-table.tsx';
import {
  EmptyState,
  Flagged,
  Loaded,
  Mono,
  PageHeader,
  Panel,
  Stat,
  Stats,
  StatusDot,
  StatusPill,
  statusTone,
  type Tone,
} from '../components/page.tsx';
import { InputGroup, InputGroupAddon, InputGroupInput } from '../components/ui/input.tsx';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../components/ui/select.tsx';
import { Skeleton } from '../components/ui/skeleton.tsx';
import { appsAtom, family, seriesAtom } from '../data/atoms.ts';
import { fmtMs, fmtNum, fmtPct, fmtUsd, relTime } from '../format.ts';
import { useAutoRefresh, useMediaQuery, useNow } from '../lib/hooks.ts';
import { viewResolution } from '../lib/view.ts';
import { appsRoute } from '../router.tsx';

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
 * An app as the list shows it: its summary, with `traffic` the day the
 * Overview charts (`dayTrafficAtom`) once that has arrived.
 */
interface AppRow extends AppSummary {
  /** The day's read is on its way: the figure waits for it rather than changing under the reader. */
  readonly dayLoading?: boolean;
  /** `traffic` without the bucket still counting, for the sparkline (`settled`). */
  readonly trend?: readonly number[];
}

/**
 * Prod's requests over the last 24 hours, read exactly as the Overview reads
 * its default window (the same query, window and buckets, so the same
 * cached answer): the list and the Overview give one figure. The summary's
 * hourly `traffic` starts on the hour, so it would differ by up to an hour.
 */
const DAY_QUERY: SeriesQuery = { metric: 'requests', stat: 'count', groupBy: 'status' };

const dayTrafficAtom = family((k: { apps: readonly string[]; res: QueryResolution }) => {
  const reads = k.apps.map((app) =>
    seriesAtom({ app, stage: 'prod', time: {}, res: k.res, query: DAY_QUERY }),
  );
  return Atom.readable(
    (get) => new Map(k.apps.map((app, i) => [app, get(reads[i]!)] as const)),
    (refresh) => {
      for (const r of reads) refresh(r);
    },
  );
});

/** Each bucket's requests, every status class together. */
const requestsOf = (s: SeriesResponse): number[] =>
  s.timestamps.map((_, i) => s.series.reduce((n, line) => n + (line.values[i] ?? 0), 0));

const col = columns<AppRow>();

const PROD_PROTECTED = 'Prod is protected';

const appColumn = [
  col.accessor((s) => s.app.name, {
    id: 'app',
    header: 'App',
    // The column takes the table's spare width, and the description truncates at its edge.
    meta: { className: 'w-full max-w-0' },
    cell: ({ row }) => {
      const s = row.original;
      const prod = s.stages.find((st) => st.stage === 'prod');
      return (
        <div className="min-w-48">
          <span className="flex items-center gap-1.5">
            <Link
              to="/apps/$app"
              params={{ app: s.app.name }}
              className="rounded-sm font-medium outline-hidden hover:underline focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-solid"
              onClick={(e) => e.stopPropagation()}
            >
              {s.app.name}
            </Link>
            {isProtected(s.app, 'prod') && <ProtectedMark label={PROD_PROTECTED} />}
          </span>
          <div className="truncate text-xs text-muted-foreground" title={blurbOf(s, prod?.host)}>
            {blurbOf(s, prod?.host)}
          </div>
        </div>
      );
    },
    // app-2 before app-11.
    sortFn: 'alphanumeric',
  }),
] as const;

const orgColumn = [
  col.accessor((s) => s.app.org, {
    id: 'org',
    header: 'Org',
    sortFn: 'alphanumeric',
    cell: ({ getValue }) => (
      <Link
        to="/orgs/$org"
        params={{ org: getValue() }}
        className="rounded-sm whitespace-nowrap text-muted-foreground outline-hidden hover:text-foreground hover:underline focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-solid"
        onClick={(e) => e.stopPropagation()}
      >
        {getValue()}
      </Link>
    ),
  }),
] as const;

const figureColumns = [
  col.accessor((s) => appHealth(s).rank, {
    id: 'status',
    header: 'Status',
    cell: ({ row }) => {
      const h = appHealth(row.original);
      return <StatusPill tone={h.tone}>{h.label}</StatusPill>;
    },
  }),
  col.accessor((s) => dayTotal(s) ?? -1, {
    id: 'traffic',
    header: 'Requests, 24h',
    cell: ({ row }) => {
      const s = row.original;
      const total = dayTotal(s);
      return s.dayLoading ? (
        <div aria-busy className="flex h-[22px] items-center gap-3">
          <Skeleton className="h-3.5 w-20" />
          <Skeleton className="h-3 w-8" />
        </div>
      ) : (
        <div className="flex items-center gap-3">
          <Sparkline values={s.trend ?? s.traffic ?? []} width={80} height={22} />
          <span className="text-xs text-muted-foreground tabular">
            {total === undefined ? '—' : fmtNum(total)}
          </span>
        </div>
      );
    },
  }),
  col.accessor((s) => s.health?.errorRate ?? -1, {
    id: 'errors',
    header: '5xx, 1h',
    meta: { numeric: true },
    cell: ({ row }) => {
      const rate = row.original.health?.errorRate;
      return (
        <Flagged tone={rate !== undefined && rate > 0.01 ? 'bad' : undefined}>
          {rate === undefined ? '—' : fmtPct(rate)}
        </Flagged>
      );
    },
  }),
  col.accessor((s) => s.health?.p95 ?? -1, {
    id: 'p95',
    header: 'p95, 1h',
    meta: { numeric: true },
    cell: ({ row }) => fmtMs(row.original.health?.p95),
  }),
  col.accessor((s) => s.costMonthToDateUsd ?? -1, {
    id: 'cost',
    header: 'Cost, MTD',
    meta: { numeric: true },
    cell: ({ row }) => fmtUsd(row.original.costMonthToDateUsd),
  }),
  col.accessor((s) => s.lastDeployment?.createdAt ?? '', {
    id: 'deployed',
    header: 'Last deploy',
    cell: ({ row }) => <LastDeploy summary={row.original} />,
  }),
] as const;

/** The table's columns: with each app's org when the list holds more than one org's apps. */
const appColumns = {
  plain: col.columns([...appColumn, ...figureColumns]),
  withOrg: col.columns([...appColumn, ...orgColumn, ...figureColumns]),
};

/** Prod's requests over the last 24 hours: the counts its sparkline draws, summed. */
const dayTotal = (s: AppRow): number | undefined =>
  s.dayLoading ? undefined : s.traffic?.reduce((n, v) => n + v, 0);

/** What the app is, in a line: its description, else where prod serves, else its repo. */
const blurbOf = (s: AppSummary, host: string | undefined): string => s.app.description ?? host ?? s.app.repo;

function LastDeploy({ summary }: { summary: AppSummary }) {
  const d = summary.lastDeployment;
  if (!d) return <span className="text-muted-foreground">Never deployed</span>;
  return (
    <div className="flex items-center gap-2 whitespace-nowrap">
      <StatusDot tone={statusTone(d.status)} label={d.status} />
      <Mono className="text-muted-foreground">{d.commit?.slice(0, 7) ?? d.stage}</Mono>
      <span className="text-muted-foreground">{relTime(d.createdAt)}</span>
    </div>
  );
}

/** The table's rows as stacked cards, for narrow screens. Each links to its app. */
function AppCards({ apps, showOrg }: { apps: readonly AppRow[]; showOrg: boolean }) {
  if (apps.length === 0) return <EmptyState title="No app matches">Try another name.</EmptyState>;
  return (
    <ul className="flex flex-col border-t">
      {apps.map((s) => {
        const h = appHealth(s);
        const prod = s.stages.find((st) => st.stage === 'prod');
        const rate = s.health?.errorRate;
        const total = dayTotal(s);
        return (
          <li key={s.app.name} className="border-b last:border-0">
            <Link
              to="/apps/$app"
              params={{ app: s.app.name }}
              className="flex flex-col gap-3 px-5 py-4 outline-hidden hover:bg-muted focus-visible:bg-muted focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring focus-visible:outline-solid active:bg-accent"
            >
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <div className="flex items-center gap-1.5">
                    <span className="truncate font-medium">{s.app.name}</span>
                    {isProtected(s.app, 'prod') && <ProtectedMark label={PROD_PROTECTED} />}
                  </div>
                  <div className="truncate text-xs text-muted-foreground">
                    {showOrg && `${s.app.org} · `}
                    {blurbOf(s, prod?.host)}
                  </div>
                </div>
                <StatusPill tone={h.tone}>{h.label}</StatusPill>
              </div>
              {/* The first label is the longest. */}
              <dl className="grid max-w-lg grid-cols-[1.3fr_1fr_1fr_1fr] gap-2 text-sm">
                <CardFigure label="Requests, 24h">
                  {s.dayLoading ? (
                    <span className="flex h-5 items-center">
                      <Skeleton className="h-3.5 w-10" />
                    </span>
                  ) : total === undefined ? (
                    '—'
                  ) : (
                    fmtNum(total)
                  )}
                </CardFigure>
                <CardFigure label="5xx">
                  <Flagged tone={rate !== undefined && rate > 0.01 ? 'bad' : undefined}>
                    {rate === undefined ? '—' : fmtPct(rate)}
                  </Flagged>
                </CardFigure>
                <CardFigure label="p95">{fmtMs(s.health?.p95)}</CardFigure>
                <CardFigure label="Cost, MTD">{fmtUsd(s.costMonthToDateUsd)}</CardFigure>
              </dl>
              <div className="text-[13px]">
                <LastDeploy summary={s} />
              </div>
            </Link>
          </li>
        );
      })}
    </ul>
  );
}

function CardFigure({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="truncate text-xs text-muted-foreground">{label}</dt>
      <dd className="truncate tabular">{children}</dd>
    </div>
  );
}

/** The org select's value for every org. Org names are letters, digits and hyphens, so it's none of them. */
const ALL_ORGS = ':all';

export function AppsPage() {
  const result = useAtomValue(appsAtom);
  useAutoRefresh(appsAtom, true);
  const navigate = useNavigate();
  const { org } = appsRoute.useSearch();
  const [filter, setFilter] = useState('');
  return (
    <>
      <PageHeader
        title="Apps"
        description="Each app's production stage over the last hour, and its last 24 hours of traffic."
      />
      <Loaded result={result}>
        {(apps) => (
          <AppsBody
            apps={apps}
            org={org}
            setOrg={(next) =>
              void navigate({ to: '/', search: (prev) => ({ ...prev, org: next }), replace: true })
            }
            filter={filter}
            setFilter={setFilter}
            onOpen={(app) => void navigate({ to: '/apps/$app', params: { app } })}
          />
        )}
      </Loaded>
    </>
  );
}

function AppsBody({
  apps: every,
  org,
  setOrg,
  filter,
  setFilter,
  onOpen,
}: {
  apps: readonly AppSummary[];
  /** The one org whose apps are shown. */
  org: string | undefined;
  setOrg: (org: string | undefined) => void;
  filter: string;
  setFilter: (v: string) => void;
  onOpen: (app: string) => void;
}) {
  const orgs = useMemo(
    () => [...new Set([...every.map((s) => s.app.org), ...(org ? [org] : [])])].toSorted(),
    [every, org],
  );
  const apps = useMemo(() => (org ? every.filter((s) => s.app.org === org) : every), [every, org]);
  // Each app's org is worth a column only when the list holds more than one org's apps.
  const showOrg = orgs.length > 1 && !org;
  // Below lg the seven columns would scroll inside the card; a list of cards shows them all.
  const narrow = useMediaQuery('(max-width: 1023px)');
  const now = useNow(60_000);
  const res = viewResolution({}, now);
  // Every org's apps, so narrowing to one org reads nothing new.
  const prodApps = useMemo(() => every.filter((s) => s.health).map((s) => s.app.name), [every]);
  const dayAtom = dayTrafficAtom({ apps: prodApps, res });
  useAutoRefresh(dayAtom, true);
  const days = useAtomValue(dayAtom);
  const rows = useMemo(
    () =>
      apps.map((s): AppRow => {
        const day = days.get(s.app.name);
        if (!day) return s;
        const value = Option.getOrUndefined(AsyncResult.value(day));
        // A failed read keeps the summary's own hours rather than a blank.
        if (!value) return AsyncResult.isFailure(day) ? s : { ...s, dayLoading: true };
        const traffic = requestsOf(value);
        const starts = value.timestamps.map((t) => Date.parse(t));
        return { ...s, traffic, trend: settled(traffic, starts, QUERY_RESOLUTION_MS[value.res], now) };
      }),
    [apps, days, now],
  );
  const shown = useMemo(() => {
    const f = filter.trim().toLowerCase();
    const matching = f
      ? rows.filter((s) =>
          [s.app.name, s.app.description ?? '', s.app.repo].some((v) => v.toLowerCase().includes(f)),
        )
      : rows;
    // Trouble first, then by name, numbers in names by value (app-2 before app-11).
    return matching.toSorted(
      (a, b) =>
        appHealth(a).rank - appHealth(b).rank ||
        a.app.name.localeCompare(b.app.name, undefined, { numeric: true }),
    );
  }, [rows, filter]);

  if (every.length === 0) {
    return (
      <Panel>
        <EmptyState title="No apps yet">
          Create one with <Mono>plat init my-app</Mono>, then{' '}
          <Mono>plat apps create my-app --repo you/my-app</Mono>.
        </EmptyState>
      </Panel>
    );
  }

  const firing = apps.reduce((n, s) => n + (s.alerts?.alarm ?? 0), 0);
  const withProd = apps.filter((s) => s.health).length;
  const down = apps.filter((s) => s.health?.up === false).length;
  const up = apps.filter((s) => s.health?.up === true).length;
  // How many serve, and whether they're up: "4 up", "3 with a prod stage, 1 down".
  const appsNote = [
    withProd < apps.length && `${withProd} with a prod stage`,
    down > 0
      ? `${down} down`
      : up > 0 && up === withProd && (withProd === apps.length ? `${up} up` : 'all up'),
  ]
    .filter(Boolean)
    .join(', ');
  const orgSelect = orgs.length > 1 && (
    <Select
      value={org ?? ALL_ORGS}
      onValueChange={(v) => setOrg(v === ALL_ORGS || typeof v !== 'string' ? undefined : v)}
    >
      <SelectTrigger aria-label="Org filter" className="w-40">
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        <SelectItem value={ALL_ORGS} label="All orgs">
          All orgs
        </SelectItem>
        {orgs.map((o) => (
          <SelectItem key={o} value={o} label={o}>
            {o}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
  const filterBox = (
    <InputGroup className="w-64">
      <InputGroupAddon>
        <Search />
      </InputGroupAddon>
      <InputGroupInput
        aria-label="Filter apps"
        placeholder="Filter by name or repo"
        value={filter}
        onValueChange={setFilter}
      />
    </InputGroup>
  );
  const reqPerMin = apps.reduce((n, s) => n + (s.health?.reqPerMin ?? 0), 0);
  const cost = apps.reduce((n, s) => n + (s.costMonthToDateUsd ?? 0), 0);
  return (
    <div className="flex flex-col gap-4">
      <Stats>
        <Stat label="Apps" value={apps.length} note={appsNote || undefined} />
        <Stat
          label="Firing alerts"
          value={firing}
          tone={firing ? 'bad' : undefined}
          note={firing ? 'across prod stages' : 'none firing'}
        />
        <Stat label="Requests" value={`${fmtNum(reqPerMin)}/min`} note="all prod stages, last hour" />
        <Stat label="Cost, month to date" value={fmtUsd(cost)} note="tagged to apps" />
      </Stats>
      <Panel
        flush
        title={`${shown.length} ${shown.length === 1 ? 'app' : 'apps'}${org ? ` in ${org}` : ''}`}
        actions={
          <>
            {orgSelect}
            {filterBox}
          </>
        }
        actionsFill
      >
        {narrow ? (
          <AppCards apps={shown} showOrg={showOrg} />
        ) : (
          <DataTable
            columns={showOrg ? appColumns.withOrg : appColumns.plain}
            data={shown}
            getRowId={(s) => s.app.name}
            onRowClick={(s) => onOpen(s.app.name)}
            empty={<EmptyState title="No app matches">Try another name.</EmptyState>}
          />
        )}
      </Panel>
    </div>
  );
}
