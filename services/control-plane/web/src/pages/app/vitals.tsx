/**
 * Core Web Vitals as real visitors had them, after Vercel's Speed Insights:
 * each vital's p75 with Google's rating and the split of page loads into
 * good, needs-improvement and poor; the chosen one over time with the
 * deployments that moved it; every page and device; and the elements behind
 * poor LCP, INP and CLS. Clicking a page or device filters the page by it.
 */
import { useAtomValue } from '@effect/atom-react';
import {
  type AnalyticsDimension,
  type Vital,
  VITAL_SPECS,
  VITALS,
  type VitalElementsResponse,
  type VitalSummary,
  type VitalsResponse,
} from '@ericminassian/platform-core';
import { useNavigate } from '@tanstack/react-router';
import { AsyncResult } from 'effect/reactivity';
import { useMemo } from 'react';
import { FilterBar, ValueText } from '../../components/analytics/filters.tsx';
import { RequiresAnalytics } from '../../components/analytics/gate.tsx';
import { ShareBar, VitalValue } from '../../components/analytics/vitals.tsx';
import { TimeChart } from '../../components/charts/time-chart.tsx';
import { columns, DataTable } from '../../components/data-table.tsx';
import {
  EmptyState,
  ErrorNotice,
  Loaded,
  Loading,
  Mono,
  PageHeader,
  Panel,
  StatusPill,
  TableLoading,
} from '../../components/page.tsx';
import { Segmented } from '../../components/ui/segmented.tsx';
import { Skeleton } from '../../components/ui/skeleton.tsx';
import { vitalElementsAtom, vitalsAtom } from '../../data/analytics.ts';
import { fmtNum } from '../../format.ts';
import {
  bucketWord,
  countOf,
  filterSearch,
  fmtVital,
  fmtVitalTick,
  RATING_LABEL,
  RATING_TONE,
  ratingOf,
  resMs,
  thresholdsOf,
  toggleFilter,
  VITAL_ABOUT,
  VITAL_LABELS,
  VITAL_NAMES,
  withoutFilter,
} from '../../lib/analytics.ts';
import { useAutoRefresh, useStage, useSticky, useTime } from '../../lib/hooks.ts';
import type { TimeSearch } from '../../lib/time.ts';
import { cn } from '../../lib/utils.ts';
import { vitalsRoute } from '../../router.tsx';

type ElementVital = 'lcp' | 'inp' | 'cls';

const ELEMENT_VITALS: ReadonlyArray<{ value: ElementVital; label: string }> = [
  { value: 'lcp', label: 'LCP' },
  { value: 'inp', label: 'INP' },
  { value: 'cls', label: 'CLS' },
];

/** What the elements behind each vital are. */
const ELEMENT_NOUN: Record<ElementVital, string> = {
  lcp: 'The largest element of page loads with a poor LCP',
  inp: 'The interactions that responded slowest',
  cls: 'The elements that moved the layout most',
};

export function VitalsPage() {
  const { app } = vitalsRoute.useParams();
  const stage = useStage();
  return (
    <RequiresAnalytics app={app} stage={stage} title="Vitals">
      <Vitals app={app} stage={stage} />
    </RequiresAnalytics>
  );
}

function Vitals({ app, stage }: { app: string; stage: string }) {
  const search = vitalsRoute.useSearch();
  const navigate = useNavigate({ from: vitalsRoute.fullPath });
  const time = useTime();
  const filters = useMemo(() => search.f ?? [], [search.f]);
  const vital: Vital = search.vital ?? 'lcp';
  const set = (patch: Record<string, unknown>) =>
    void navigate({ search: (prev) => ({ ...prev, ...patch }), replace: true });
  const onFilter = (dim: AnalyticsDimension, value: string) =>
    void navigate({
      search: (prev) => ({ ...prev, f: filterSearch(toggleFilter(filters, { dim, value })) }),
    });

  const atom = vitalsAtom({ app, stage, time: time.search, f: filters });
  useAutoRefresh(atom, time.search.from === undefined);
  const result = useSticky(useAtomValue(atom));
  const data = AsyncResult.isSuccess(result) ? result.value : undefined;
  const dim = result.waiting && 'opacity-70';

  return (
    <>
      <PageHeader
        title="Vitals"
        description="Core Web Vitals at the 75th percentile of page loads, rated by Google’s thresholds."
      />
      <FilterBar
        filters={filters}
        onRemove={(d) => set({ f: filterSearch(withoutFilter(filters, d)) })}
        onClear={() => set({ f: undefined })}
        source={data?.source}
      />
      {result._tag === 'Failure' && <ErrorNotice error={result.cause} />}
      <fieldset
        className={cn(
          'm-0 grid min-w-0 grid-cols-2 gap-3 border-0 p-0 transition-opacity md:grid-cols-3 xl:grid-cols-5',
          dim,
        )}
      >
        <legend className="sr-only">Vitals</legend>
        {VITALS.map((v) => (
          <VitalCard
            key={v}
            vital={v}
            summary={data?.vitals.find((s) => s.vital === v)}
            loading={!data}
            selected={v === vital}
            onSelect={() => set({ vital: v === 'lcp' ? undefined : v })}
          />
        ))}
      </fieldset>
      <Panel
        title={`${VITAL_LABELS[vital]} over time`}
        description={`p75${data ? ` per ${bucketWord(data.res)}` : ''}. ${thresholdsOf(vital)}.`}
      >
        <VitalChart data={data} vital={vital} className={dim || undefined} />
      </Panel>
      <Panel flush title="Pages" description="Each page’s p75, busiest first">
        {data ? (
          <div className={cn('transition-opacity', dim)}>
            <PagesTable
              data={data}
              vital={vital}
              onFilter={onFilter}
              active={filters.find((f) => f.dim === 'page')?.value}
            />
          </div>
        ) : (
          <TableLoading rows={6} rowHeight={47} />
        )}
      </Panel>
      <div className="grid grid-cols-1 items-start gap-4 xl:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
        <Panel flush title="Devices">
          {data ? (
            <div className={cn('transition-opacity', dim)}>
              <DevicesTable
                data={data}
                vital={vital}
                onFilter={onFilter}
                active={filters.find((f) => f.dim === 'device')?.value}
              />
            </div>
          ) : (
            <TableLoading rows={3} rowHeight={47} />
          )}
        </Panel>
        <Elements
          app={app}
          stage={stage}
          time={time.search}
          vital={search.elements ?? (vital === 'inp' || vital === 'cls' ? vital : 'lcp')}
          onVital={(elements) => set({ elements })}
        />
      </div>
    </>
  );
}

function VitalCard({
  vital,
  summary,
  loading,
  selected,
  onSelect,
}: {
  vital: Vital;
  summary: VitalSummary | undefined;
  loading: boolean;
  selected: boolean;
  onSelect: () => void;
}) {
  const rating = ratingOf(vital, summary?.p75);
  return (
    <button
      type="button"
      aria-pressed={selected}
      aria-label={`${VITAL_LABELS[vital]}: ${summary ? fmtVital(vital, summary.p75) : 'loading'}${rating ? `, ${RATING_LABEL[rating].toLowerCase()}` : ''}`}
      onClick={onSelect}
      className={cn(
        'flex min-w-0 cursor-default flex-col gap-3 rounded-xl border bg-card px-4 py-3.5 text-left outline-hidden transition-[border-color,box-shadow,background-color] hover:border-border-strong focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring focus-visible:outline-solid active:bg-muted',
        selected &&
          'border-foreground/45 bg-muted/60 shadow-[0_0_0_1px_color-mix(in_oklab,var(--foreground)_45%,transparent)] hover:border-foreground/45',
      )}
    >
      <div className="flex min-w-0 items-baseline gap-2">
        <span className="text-sm font-semibold">{VITAL_LABELS[vital]}</span>
        <span className="truncate text-xs text-muted-foreground" title={VITAL_ABOUT[vital]}>
          {VITAL_NAMES[vital]}
        </span>
      </div>
      {loading ? (
        <div aria-busy className="flex flex-col gap-3">
          <Skeleton className="h-8 w-28" />
          <Skeleton className="h-7" />
        </div>
      ) : (
        <>
          <div className="flex min-w-0 items-center gap-2.5">
            <span
              className={cn(
                'text-2xl font-semibold tracking-tight tabular',
                !summary?.count && 'text-subtle',
              )}
            >
              {fmtVital(vital, summary?.p75)}
            </span>
            {rating && (
              <StatusPill tone={RATING_TONE[rating]} className="truncate">
                {RATING_LABEL[rating]}
              </StatusPill>
            )}
          </div>
          {summary && summary.count > 0 ? (
            <ShareBar good={summary.good} needsImprovement={summary.needsImprovement} poor={summary.poor} />
          ) : (
            <p className="h-[26px] text-xs text-muted-foreground">No page loads reported it</p>
          )}
        </>
      )}
      <span className="-mt-1 text-xs text-muted-foreground tabular">
        {summary ? countOf(summary.count, 'page load', 'page loads') : '\u00a0'}
      </span>
    </button>
  );
}

const CHART_HEIGHT = 220;

function VitalChart({
  data,
  vital,
  className,
}: {
  data: VitalsResponse | undefined;
  vital: Vital;
  className?: string | undefined;
}) {
  const chart = useMemo(
    () =>
      data && {
        timestamps: data.series.map((s) => Date.parse(s.t)),
        series: [
          {
            key: vital,
            label: `${VITAL_LABELS[vital]} p75`,
            color: 'var(--chart-1)',
            values: data.series.map((s) => s[vital]),
          },
        ],
        guides: [
          { value: VITAL_SPECS[vital].good, color: 'var(--ok-mark)' },
          { value: VITAL_SPECS[vital].poor, color: 'var(--bad-mark)' },
        ],
      },
    [data, vital],
  );
  if (!data || !chart) return <Skeleton aria-busy style={{ height: CHART_HEIGHT }} />;
  if (!data.series.some((s) => s[vital] !== null))
    return (
      <div style={{ height: CHART_HEIGHT }} className="grid place-items-center">
        <EmptyState title={`No page loads reported ${VITAL_LABELS[vital]} in this range`} />
      </div>
    );
  return (
    <div className={cn('transition-opacity', className)}>
      <TimeChart
        timestamps={chart.timestamps}
        stepMs={resMs(data.res)}
        series={chart.series}
        kind="line"
        format={fmtVitalTick(vital)}
        height={CHART_HEIGHT}
        // The good bound always shows, so a line reads against it.
        minTop={VITAL_SPECS[vital].good * 1.15}
        guides={chart.guides}
        ariaLabel={`${VITAL_LABELS[vital]} p75 over time`}
      />
    </div>
  );
}

type PageRow = VitalsResponse['pages'][number];
type DeviceRow = VitalsResponse['devices'][number];

/** One column per vital, the chosen one first after the counts. */
function vitalColumns<R extends Record<Vital, number | null>>(
  col: ReturnType<typeof columns<R>>,
  vital: Vital,
) {
  return [vital, ...VITALS.filter((v) => v !== vital)].map((v) =>
    col.accessor((r) => r[v] ?? -1, {
      id: v,
      header: () => <span className={cn(v === vital && 'text-foreground')}>{VITAL_LABELS[v]}</span>,
      meta: { numeric: true },
      cell: ({ row }) => <VitalValue vital={v} value={row.original[v]} />,
    }),
  );
}

const pageCol = columns<PageRow>();
const deviceCol = columns<DeviceRow>();

function pageColumns(vital: Vital) {
  return pageCol.columns([
    pageCol.accessor('route', {
      header: 'Page',
      cell: ({ getValue }) => <Mono className="block max-w-[28rem] truncate">{getValue()}</Mono>,
    }),
    pageCol.accessor('views', {
      header: 'Views',
      meta: { numeric: true },
      cell: ({ getValue }) => fmtNum(getValue()),
    }),
    ...vitalColumns(pageCol, vital),
  ]);
}

function PagesTable({
  data,
  vital,
  active,
  onFilter,
}: {
  data: VitalsResponse;
  vital: Vital;
  active: string | undefined;
  onFilter: (dim: AnalyticsDimension, value: string) => void;
}) {
  const tableColumns = useMemo(() => pageColumns(vital), [vital]);
  return (
    <DataTable
      columns={tableColumns}
      data={data.pages}
      getRowId={(r) => r.route}
      initialSorting={[{ id: 'views', desc: true }]}
      onRowClick={(r) => onFilter('page', r.route)}
      isSelected={(r) => r.route === active}
      empty={<EmptyState title="No page loads in this range" />}
    />
  );
}

function deviceColumns(vital: Vital) {
  return deviceCol.columns([
    deviceCol.accessor('device', {
      header: 'Device',
      cell: ({ getValue }) => <ValueText dim="device" value={getValue()} />,
    }),
    deviceCol.accessor('views', {
      header: 'Views',
      meta: { numeric: true },
      cell: ({ getValue }) => fmtNum(getValue()),
    }),
    ...vitalColumns(deviceCol, vital).slice(0, 3),
  ]);
}

function DevicesTable({
  data,
  vital,
  active,
  onFilter,
}: {
  data: VitalsResponse;
  vital: Vital;
  active: string | undefined;
  onFilter: (dim: AnalyticsDimension, value: string) => void;
}) {
  const tableColumns = useMemo(() => deviceColumns(vital), [vital]);
  return (
    <DataTable
      columns={tableColumns}
      data={data.devices}
      getRowId={(r) => r.device}
      initialSorting={[{ id: 'views', desc: true }]}
      onRowClick={(r) => onFilter('device', r.device)}
      isSelected={(r) => r.device === active}
      empty={<EmptyState title="No page loads in this range" />}
    />
  );
}

function ElementRows({ vital, rows }: { vital: ElementVital; rows: VitalElementsResponse['rows'] }) {
  if (rows.length === 0) return <EmptyState title={`No poor ${VITAL_LABELS[vital]} in this range`} />;
  return (
    <ul aria-label={`Elements behind poor ${VITAL_LABELS[vital]}`}>
      <li
        aria-hidden
        className="grid grid-cols-[minmax(0,1fr)_4rem_5rem] gap-x-3 border-b px-5 pb-2 text-xs font-medium text-muted-foreground"
      >
        <span>Element</span>
        <span className="text-right">Loads</span>
        <span className="text-right">p75</span>
      </li>
      {rows.map((r) => (
        <li
          key={`${r.element}|${r.route}`}
          className="grid grid-cols-[minmax(0,1fr)_4rem_5rem] items-center gap-x-3 border-b px-5 py-2 last:border-0"
        >
          <span className="flex min-w-0 flex-col">
            <Mono className="truncate text-[12px]">{r.element}</Mono>
            <span className="truncate font-mono text-[11.5px] text-muted-foreground">{r.route}</span>
          </span>
          <span className="text-right text-[13px] tabular">{fmtNum(r.count)}</span>
          <VitalValue vital={vital} value={r.p75} className="justify-end text-[13px]" />
        </li>
      ))}
    </ul>
  );
}

function Elements({
  app,
  stage,
  time,
  vital,
  onVital,
}: {
  app: string;
  stage: string;
  time: TimeSearch;
  vital: ElementVital;
  onVital: (vital: ElementVital) => void;
}) {
  const atom = vitalElementsAtom({ app, stage, time, vital });
  const result = useSticky(useAtomValue(atom));
  return (
    <Panel
      flush
      title="Behind poor scores"
      description={ELEMENT_NOUN[vital]}
      actions={<Segmented label="Elements of" value={vital} onChange={onVital} options={ELEMENT_VITALS} />}
    >
      <Loaded result={result} loading={<Loading rows={5} />}>
        {(value) => <ElementRows vital={vital} rows={value.rows} />}
      </Loaded>
    </Panel>
  );
}
