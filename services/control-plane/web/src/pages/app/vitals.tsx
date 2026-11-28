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
  type AnalyticsFilters,
  type Vital,
  VITAL_SPECS,
  VITALS,
  type VitalElementsResponse,
  type VitalSummary,
  type VitalsResponse,
} from '@ericminassian/platform-core';
import { useNavigate } from '@tanstack/react-router';
import type { AsyncResult } from 'effect/reactivity';
import { useMemo, useState } from 'react';
import { FilterBar, ValueText } from '../../components/analytics/filters.tsx';
import { ShareBar, VitalValue } from '../../components/analytics/vitals.tsx';
import { ChartLegend, ChartSkeleton, LEGEND_SLOT_PX } from '../../components/charts/frame.tsx';
import { TimeChart } from '../../components/charts/time-chart.tsx';
import { columns, DataTable } from '../../components/data-table.tsx';
import {
  EmptyState,
  Loaded,
  LoadError,
  Mono,
  PageHeader,
  Panel,
  StatsError,
  StatusDot,
  TableLoading,
  TONE_TEXT,
} from '../../components/page.tsx';
import { Button } from '../../components/ui/button.tsx';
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
import { STEADY_REQUESTS } from '../../lib/series.ts';
import type { TimeSearch } from '../../lib/time.ts';
import { cn } from '../../lib/utils.ts';
import { viewResolution } from '../../lib/view.ts';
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
  return <Vitals app={app} stage={stage} />;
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

  // The page's buckets, as every chart of the range draws them (30 minutes for a day).
  const res = viewResolution(time.search, time.window.to);
  const atom = vitalsAtom({ app, stage, time: time.search, res, f: filters });
  useAutoRefresh(atom, time.search.from === undefined);
  const result = useSticky(useAtomValue(atom));
  const source = result._tag === 'Success' ? result.value.source : undefined;
  // The buckets of the answer on screen (a held one keeps its own until the new one arrives).
  const shownRes = result._tag === 'Success' ? result.value.res : res;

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
        source={source}
      />
      <Loaded
        result={result}
        loading={<VitalCardsLoading />}
        renderFailure={(error) => <StatsError error={error} />}
      >
        {(data) => (
          <VitalCards
            data={data}
            selected={vital}
            onSelect={(v) => set({ vital: v === 'lcp' ? undefined : v })}
          />
        )}
      </Loaded>
      <Panel
        title={`${VITAL_LABELS[vital]} over time`}
        description={`p75 per ${bucketWord(shownRes)}; ${thresholdsOf(vital)}`}
      >
        <Loaded
          result={result}
          loading={<ChartSkeleton height={CHART_HEIGHT + LEGEND_SLOT_PX} />}
          renderFailure={(error) => (
            <div className="grid place-items-center" style={{ height: CHART_HEIGHT + LEGEND_SLOT_PX }}>
              <LoadError error={error} />
            </div>
          )}
        >
          {(data) => <VitalChart data={data} vital={vital} />}
        </Loaded>
      </Panel>
      <Breakdown
        result={result}
        vital={vital}
        filters={filters}
        onFilter={onFilter}
        // In the URL, so a link shows the same rows; a device filter opens on the devices it picked from.
        by={search.by ?? (filters.some((f) => f.dim === 'device') ? 'device' : 'page')}
        onBy={(by) => set({ by: by === 'page' ? undefined : by })}
      />
      <Elements
        app={app}
        stage={stage}
        time={time.search}
        filters={filters}
        vital={search.elements ?? (vital === 'inp' || vital === 'cls' ? vital : 'lcp')}
        onVital={(elements) => set({ elements })}
      />
    </>
  );
}

// ---------------------------------------------------------------------------
// The vitals, one card each
// ---------------------------------------------------------------------------

/**
 * Five in a row where they fit; else the three Core Web Vitals over the other
 * two, and on a phone two by two with the last across both.
 */
const CARD_GRID =
  'm-0 grid min-w-0 grid-cols-2 gap-3 border-0 p-0 @min-[40rem]:grid-cols-6 @min-[64rem]:grid-cols-5';
const CARD_SPAN = (i: number) =>
  i < 3
    ? '@min-[40rem]:col-span-2 @min-[64rem]:col-span-1'
    : cn('@min-[40rem]:col-span-3 @min-[64rem]:col-span-1', i === 4 && '@max-[40rem]:col-span-2');

const CARD =
  'flex min-w-0 flex-col rounded-xl border bg-card px-4 pt-3.5 pb-3 text-left transition-[border-color,box-shadow,background-color]';

function VitalCards({
  data,
  selected,
  onSelect,
}: {
  data: VitalsResponse;
  selected: Vital;
  onSelect: (vital: Vital) => void;
}) {
  return (
    <fieldset className={CARD_GRID}>
      <legend className="sr-only">Vitals</legend>
      {VITALS.map((v, i) => (
        <VitalCard
          key={v}
          vital={v}
          summary={data.vitals.find((s) => s.vital === v)}
          selected={v === selected}
          onSelect={() => onSelect(v)}
          className={CARD_SPAN(i)}
        />
      ))}
    </fieldset>
  );
}

/**
 * A card's name line: the vital's short name, and its full one where the
 * cards are wide enough for it (not two to a row on a phone).
 */
function VitalName({ vital }: { vital: Vital }) {
  return (
    <span className="flex min-w-0 items-baseline gap-2" title={VITAL_ABOUT[vital]}>
      <span className="text-sm font-semibold">{VITAL_LABELS[vital]}</span>
      <span className="truncate text-xs text-muted-foreground @max-[40rem]:hidden">{VITAL_NAMES[vital]}</span>
    </span>
  );
}

function VitalCard({
  vital,
  summary,
  selected,
  onSelect,
  className,
}: {
  vital: Vital;
  summary: VitalSummary | undefined;
  selected: boolean;
  onSelect: () => void;
  className?: string;
}) {
  const measured = summary && summary.count > 0 ? summary : undefined;
  const rating = ratingOf(vital, measured?.p75);
  return (
    <button
      type="button"
      aria-pressed={selected}
      aria-label={`${VITAL_LABELS[vital]}: ${measured ? fmtVital(vital, measured.p75) : 'no page loads'}${rating ? `, ${RATING_LABEL[rating].toLowerCase()}` : ''}`}
      onClick={onSelect}
      className={cn(
        CARD,
        'cursor-default outline-hidden hover:border-border-strong focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring focus-visible:outline-solid active:bg-muted',
        selected &&
          'border-foreground/45 bg-muted/60 shadow-[0_0_0_1px_color-mix(in_oklab,var(--foreground)_45%,transparent)] hover:border-foreground/45',
        className,
      )}
    >
      <VitalName vital={vital} />
      <span
        className={cn(
          'mt-1.5 text-2xl leading-8 font-semibold tracking-tight whitespace-nowrap tabular',
          !measured && 'text-subtle',
        )}
      >
        {fmtVital(vital, measured?.p75)}
      </span>
      {/* The rating in words, in its own line: beside the figure it pushed a long one out of the card. */}
      <span className="flex h-5 min-w-0 items-center gap-1.5 text-[13px]">
        {rating ? (
          <>
            <StatusDot tone={RATING_TONE[rating]} />
            <span className={cn('truncate', TONE_TEXT[RATING_TONE[rating]])}>{RATING_LABEL[rating]}</span>
          </>
        ) : (
          <span className="truncate text-muted-foreground">No page loads reported it</span>
        )}
      </span>
      {measured ? (
        <ShareBar
          good={measured.good}
          needsImprovement={measured.needsImprovement}
          poor={measured.poor}
          className="mt-3"
        />
      ) : (
        // The bar's track and its line of shares, empty: every card is as tall as the others.
        <span aria-hidden className="mt-3 flex flex-col gap-1.5">
          <span className="h-1.5 rounded-full bg-accent" />
          <span className="text-xs">{'​'}</span>
        </span>
      )}
      <span className="mt-1.5 text-xs text-muted-foreground tabular">
        {countOf(summary?.count ?? 0, 'page load', 'page loads')}
      </span>
    </button>
  );
}

/** The cards while they load: the same line boxes, each line a bar. */
function VitalCardsLoading() {
  return (
    <div aria-busy className={CARD_GRID}>
      {VITALS.map((v, i) => (
        <div key={v} className={cn(CARD, CARD_SPAN(i))}>
          <VitalName vital={v} />
          <span className="mt-1.5 flex h-8 items-center">
            <Skeleton className="h-6 w-20" />
          </span>
          <span className="flex h-5 items-center">
            <Skeleton className="h-3 w-16" />
          </span>
          <span className="mt-3 flex flex-col gap-1.5">
            <Skeleton className="h-1.5 rounded-full" />
            <span className="flex items-center text-xs">
              {'​'}
              <Skeleton className="h-2.5 w-full" />
            </span>
          </span>
          <span className="mt-1.5 flex items-center text-xs">
            {'​'}
            <Skeleton className="h-2.5 w-20" />
          </span>
        </div>
      ))}
    </div>
  );
}

// ---------------------------------------------------------------------------
// The chosen vital over time
// ---------------------------------------------------------------------------

const CHART_HEIGHT = 220;

/** A vital's bounds, dashed and named on the chart. */
const guidesOf = (vital: Vital) => [
  { value: VITAL_SPECS[vital].good, label: 'Good' },
  { value: VITAL_SPECS[vital].poor, label: 'Poor' },
];

/**
 * Whether a vital's p75s stand on too few page loads to join as a line. The
 * series doesn't say how many each bucket had, so the window's average stands
 * in: under `STEADY_REQUESTS` a bucket, most buckets are too few (a preview
 * stage, a quiet night), and every bucket is a dot, as a quiet stage's latency is.
 */
function sparse(data: VitalsResponse, vital: Vital): boolean {
  const loads = data.vitals.find((v) => v.vital === vital)?.count ?? 0;
  const buckets = data.series.filter((s) => s[vital] !== null).length;
  return buckets > 0 && loads / buckets < STEADY_REQUESTS;
}

const SPARSE_NOTE = ['too few page loads for a line: each bucket is a dot'];

function VitalChart({ data, vital }: { data: VitalsResponse; vital: Vital }) {
  const chart = useMemo(() => {
    const dots = sparse(data, vital);
    return {
      timestamps: data.series.map((s) => Date.parse(s.t)),
      series: [
        {
          key: vital,
          label: `${VITAL_LABELS[vital]} p75`,
          color: 'var(--chart-1)',
          values: data.series.map((s) => s[vital]),
          dots,
        },
      ],
      guides: guidesOf(vital),
      notes: dots ? SPARSE_NOTE : [],
    };
  }, [data, vital]);
  return (
    <div className="min-w-0">
      {/* One series, named by the title: the legend's line is kept, so the plot sits where its neighbours' do. */}
      <ChartLegend items={[]} line notes={chart.notes} />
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
        empty={`No page loads reported ${VITAL_LABELS[vital]} in this range`}
        ariaLabel={`${VITAL_LABELS[vital]} p75 over time`}
      />
    </div>
  );
}

// ---------------------------------------------------------------------------
// By page and by device
// ---------------------------------------------------------------------------

type PageRow = VitalsResponse['pages'][number];
type DeviceRow = VitalsResponse['devices'][number];
type By = 'page' | 'device';

const BY: ReadonlyArray<{ value: By; label: string }> = [
  { value: 'page', label: 'Pages' },
  { value: 'device', label: 'Devices' },
];

/** On a phone the table keeps the chosen vital and the next, so the pages keep room for their paths. */
const PHONE_VITALS = 2;

/** One column per vital, the chosen one first after the counts. */
function vitalColumns<R extends Record<Vital, number | null>>(
  col: ReturnType<typeof columns<R>>,
  vital: Vital,
) {
  return [vital, ...VITALS.filter((v) => v !== vital)].map((v, i) =>
    col.accessor((r) => r[v] ?? -1, {
      id: v,
      header: () => <span className={cn(v === vital && 'text-foreground')}>{VITAL_LABELS[v]}</span>,
      meta: {
        numeric: true,
        ...(i >= PHONE_VITALS ? { className: 'max-sm:hidden', headerClassName: 'max-sm:hidden' } : {}),
      },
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
      meta: { className: 'w-full max-w-0' },
      cell: ({ getValue }) => (
        <Mono className="block truncate" title={getValue()}>
          {getValue()}
        </Mono>
      ),
    }),
    pageCol.accessor('views', {
      header: 'Views',
      meta: { numeric: true },
      cell: ({ getValue }) => fmtNum(getValue()),
    }),
    ...vitalColumns(pageCol, vital),
  ]);
}

function deviceColumns(vital: Vital) {
  return deviceCol.columns([
    deviceCol.accessor('device', {
      header: 'Device',
      meta: { className: 'w-full' },
      cell: ({ getValue }) => <ValueText dim="device" value={getValue()} />,
    }),
    deviceCol.accessor('views', {
      header: 'Views',
      meta: { numeric: true },
      cell: ({ getValue }) => fmtNum(getValue()),
    }),
    ...vitalColumns(deviceCol, vital),
  ]);
}

/** A table row's height, loaded or not. */
const ROW_HEIGHT = 45;

/**
 * Each page's or device's p75 of every vital, in one card: a row filters the
 * page by it (and again takes the filter off).
 */
function Breakdown({
  result,
  vital,
  filters,
  onFilter,
  by,
  onBy,
}: {
  result: AsyncResult.AsyncResult<VitalsResponse, unknown>;
  vital: Vital;
  filters: AnalyticsFilters;
  onFilter: (dim: AnalyticsDimension, value: string) => void;
  by: By;
  onBy: (by: By) => void;
}) {
  const active = filters.find((f) => f.dim === by)?.value;
  const pages = useMemo(() => pageColumns(vital), [vital]);
  const devices = useMemo(() => deviceColumns(vital), [vital]);
  return (
    <Panel
      flush
      title={by === 'page' ? 'Pages' : 'Devices'}
      description="Each one’s p75, busiest first. Pick one to see only its page loads."
      actions={<Segmented label="Break down by" value={by} onChange={onBy} options={BY} />}
    >
      <Loaded result={result} loading={<TableLoading rows={6} rowHeight={ROW_HEIGHT} />}>
        {(data) =>
          by === 'page' ? (
            <DataTable
              columns={pages}
              data={data.pages}
              getRowId={(r) => r.route}
              initialSorting={[{ id: 'views', desc: true }]}
              onRowClick={(r) => onFilter('page', r.route)}
              isSelected={(r) => r.route === active}
              empty={<EmptyState title="No page loads in this range" />}
            />
          ) : (
            <DataTable
              columns={devices}
              data={data.devices}
              getRowId={(r) => r.device}
              initialSorting={[{ id: 'views', desc: true }]}
              onRowClick={(r) => onFilter('device', r.device)}
              isSelected={(r) => r.device === active}
              empty={<EmptyState title="No page loads in this range" />}
            />
          )
        }
      </Loaded>
    </Panel>
  );
}

// ---------------------------------------------------------------------------
// Behind poor scores
// ---------------------------------------------------------------------------

/** Rows shown before "Show all". */
const ELEMENTS_SHOWN = 6;

/** One line each where there's room (element, page, loads, p75); the page under the element on a phone. */
const ELEMENT_ROW =
  'grid grid-cols-[minmax(0,1fr)_3.5rem_4.5rem] items-center gap-x-4 border-b px-5 @min-[48rem]:grid-cols-[minmax(0,3fr)_minmax(0,2fr)_4rem_5rem]';

function ElementRows({
  vital,
  rows,
  page,
}: {
  vital: ElementVital;
  rows: VitalElementsResponse['rows'];
  /** The page the page is filtered by: its rows alone. */
  page: string | undefined;
}) {
  const [all, setAll] = useState(false);
  const kept = page ? rows.filter((r) => r.route === page) : rows;
  const shown = all ? kept : kept.slice(0, ELEMENTS_SHOWN);
  if (kept.length === 0)
    return (
      <EmptyState
        title={`No poor ${VITAL_LABELS[vital]} ${page ? `on ${page} ` : ''}in this range`}
        className="py-10"
      />
    );
  return (
    <div className="flex flex-col">
      <div aria-hidden className={cn(ELEMENT_ROW, 'h-10 text-xs font-medium text-muted-foreground')}>
        <span>{vital === 'inp' ? 'Interaction' : 'Element'}</span>
        <span className="hidden @min-[48rem]:block">Page</span>
        <span className="text-right">Loads</span>
        <span className="text-right">p75</span>
      </div>
      <ul aria-label={`Elements behind poor ${VITAL_LABELS[vital]}`}>
        {shown.map((r) => (
          <li
            key={`${r.element}|${r.route}`}
            className={cn(ELEMENT_ROW, 'h-14 last:border-0 @min-[48rem]:h-11')}
          >
            <span className="flex min-w-0 flex-col">
              <Mono className="truncate text-xs" title={r.element}>
                {r.element}
              </Mono>
              <Mono className="truncate text-xs text-muted-foreground @min-[48rem]:hidden">{r.route}</Mono>
            </span>
            <Mono
              className="hidden truncate text-xs text-muted-foreground @min-[48rem]:block"
              title={r.route}
            >
              {r.route}
            </Mono>
            <span className="text-right text-sm tabular">{fmtNum(r.count)}</span>
            <VitalValue vital={vital} value={r.p75} className="justify-end text-sm" />
          </li>
        ))}
      </ul>
      {kept.length > ELEMENTS_SHOWN && (
        <div className="border-t px-5 py-2">
          <Button variant="ghost" size="xs" onClick={() => setAll(!all)} aria-expanded={all}>
            {all ? 'Show fewer' : `Show all ${kept.length}`}
          </Button>
        </div>
      )}
    </div>
  );
}

/** The elements card while it loads: its header row and rows, at their heights. */
function ElementsLoading() {
  return (
    <div aria-busy className="flex flex-col">
      <div className={cn(ELEMENT_ROW, 'h-10')}>
        <Skeleton className="h-3 w-16" />
      </div>
      {[70, 55, 62].map((w) => (
        <div key={w} className={cn(ELEMENT_ROW, 'h-14 last:border-0 @min-[48rem]:h-11')}>
          <Skeleton className="h-3.5" style={{ width: `${w}%` }} />
          <Skeleton className="hidden h-3.5 w-24 @min-[48rem]:block" />
          <Skeleton className="ml-auto h-3.5 w-8" />
          <Skeleton className="ml-auto h-3.5 w-12" />
        </div>
      ))}
    </div>
  );
}

function Elements({
  app,
  stage,
  time,
  filters,
  vital,
  onVital,
}: {
  app: string;
  stage: string;
  time: TimeSearch;
  filters: AnalyticsFilters;
  vital: ElementVital;
  onVital: (vital: ElementVital) => void;
}) {
  const atom = vitalElementsAtom({ app, stage, time, vital });
  useAutoRefresh(atom, time.from === undefined);
  const result = useSticky(useAtomValue(atom));
  const page = filters.find((f) => f.dim === 'page')?.value;
  // Attribution is read per page, not per device: a device filter doesn't narrow it.
  const everyDevice = filters.some((f) => f.dim === 'device');
  return (
    <Panel
      flush
      title="Behind poor scores"
      description={`${ELEMENT_NOUN[vital]}${everyDevice ? ', on every device' : ''}`}
      actions={<Segmented label="Elements of" value={vital} onChange={onVital} options={ELEMENT_VITALS} />}
    >
      <Loaded result={result} loading={<ElementsLoading />}>
        {(value) => (
          <ElementRows key={`${vital}|${page ?? ''}`} vital={vital} rows={value.rows} page={page} />
        )}
      </Loaded>
    </Panel>
  );
}
