/**
 * A stage's web analytics, after Vercel's: visitors, page views, sessions,
 * bounce rate and time per session against the previous period, one of them
 * over time, the visitors on the site now, and what they came for and from:
 * pages, sources, countries and devices. Clicking a row filters the whole page
 * by it; a filtered page is read from Logs Insights and says so.
 */
import { useAtomValue } from '@effect/atom-react';
import type { AnalyticsDimension, AnalyticsResponse } from '@ericminassian/platform-core';
import { useNavigate } from '@tanstack/react-router';
import { AsyncResult } from 'effect/reactivity';
import { useMemo } from 'react';
import { BreakdownCard } from '../../components/analytics/breakdown.tsx';
import { FilterBar } from '../../components/analytics/filters.tsx';
import { RequiresAnalytics } from '../../components/analytics/gate.tsx';
import { Sparkline } from '../../components/charts/sparkline.tsx';
import { TimeChart } from '../../components/charts/time-chart.tsx';
import { Delta } from '../../components/delta.tsx';
import { EmptyState, ErrorNotice, PageHeader, Panel, Stat, Stats } from '../../components/page.tsx';
import { Segmented } from '../../components/ui/segmented.tsx';
import { Skeleton } from '../../components/ui/skeleton.tsx';
import { summaryAtom } from '../../data/analytics.ts';
import { fmtNum, fmtPct } from '../../format.ts';
import {
  bounceRate,
  bucketWord,
  countOf,
  filterSearch,
  fmtSpan,
  resMs,
  sessionTime,
  toggleFilter,
  withoutFilter,
} from '../../lib/analytics.ts';
import { useAutoRefresh, useStage, useSticky, useTime } from '../../lib/hooks.ts';
import { cn } from '../../lib/utils.ts';
import { analyticsRoute } from '../../router.tsx';

type ChartFigure = 'visitors' | 'views' | 'sessions';

const FIGURES: ReadonlyArray<{ value: ChartFigure; label: string }> = [
  { value: 'visitors', label: 'Visitors' },
  { value: 'views', label: 'Page views' },
  { value: 'sessions', label: 'Sessions' },
];

type Sources = 'channel' | 'referrer' | 'utm_source' | 'utm_medium' | 'utm_campaign';
type SourceTab = 'channel' | 'referrer' | 'utm';
type UtmTag = 'utm_source' | 'utm_medium' | 'utm_campaign';

const UTM_TAGS: ReadonlyArray<{ value: UtmTag; label: string }> = [
  { value: 'utm_source', label: 'Source' },
  { value: 'utm_medium', label: 'Medium' },
  { value: 'utm_campaign', label: 'Campaign' },
];

export function AnalyticsPage() {
  const { app } = analyticsRoute.useParams();
  const stage = useStage();
  return (
    <RequiresAnalytics app={app} stage={stage} title="Analytics">
      <Analytics app={app} stage={stage} />
    </RequiresAnalytics>
  );
}

function Analytics({ app, stage }: { app: string; stage: string }) {
  const search = analyticsRoute.useSearch();
  const navigate = useNavigate({ from: analyticsRoute.fullPath });
  const time = useTime();
  const filters = useMemo(() => search.f ?? [], [search.f]);
  const set = (patch: Record<string, unknown>) =>
    void navigate({ search: (prev) => ({ ...prev, ...patch }), replace: true });
  const onFilter = (dim: AnalyticsDimension, value: string) =>
    void navigate({
      search: (prev) => ({ ...prev, f: filterSearch(toggleFilter(filters, { dim, value })) }),
    });

  const atom = summaryAtom({ app, stage, time: time.search, f: filters });
  useAutoRefresh(atom, time.search.from === undefined);
  const result = useSticky(useAtomValue(atom));
  const summary = AsyncResult.isSuccess(result) ? result.value : undefined;

  const sources: Sources = search.sources ?? 'channel';
  const sourceTab: SourceTab = sources.startsWith('utm_') ? 'utm' : (sources as 'channel' | 'referrer');
  const scope = { app, stage, time: time.search, filters, onFilter };

  return (
    <>
      <PageHeader
        title="Analytics"
        description="Visitors and page views, measured in the browsers that load this stage’s pages."
        actions={summary && <Live count={summary.live} />}
      />
      <FilterBar
        filters={filters}
        onRemove={(dim) => set({ f: filterSearch(withoutFilter(filters, dim)) })}
        onClear={() => set({ f: undefined })}
        source={summary?.source}
        sampled={summary?.sampled}
      />
      {result._tag === 'Failure' && <ErrorNotice error={result.cause} />}
      <Figures summary={summary} waiting={result.waiting} />
      <Panel
        title={FIGURES.find((f) => f.value === (search.chart ?? 'visitors'))?.label}
        description={summary ? `Per ${bucketWord(summary.res)}` : '\u00a0'}
        actions={
          <Segmented<ChartFigure>
            label="Chart"
            value={search.chart ?? 'visitors'}
            onChange={(chart) => set({ chart: chart === 'visitors' ? undefined : chart })}
            options={FIGURES}
          />
        }
      >
        <Chart summary={summary} figure={search.chart ?? 'visitors'} waiting={result.waiting} />
      </Panel>
      <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
        <BreakdownCard
          title="Pages"
          tabs={[
            { value: 'page', label: 'Pages' },
            { value: 'entry', label: 'Entry pages' },
          ]}
          tab={search.pages ?? 'page'}
          onTab={(pages) => set({ pages: pages === 'page' ? undefined : pages })}
          by={search.pages ?? 'page'}
          {...scope}
        />
        <BreakdownCard
          title="Sources"
          tabs={[
            { value: 'channel', label: 'Channels' },
            { value: 'referrer', label: 'Referrers' },
            { value: 'utm', label: 'UTM' },
          ]}
          tab={sourceTab}
          onTab={(tab) =>
            set({ sources: tab === 'channel' ? undefined : tab === 'utm' ? 'utm_source' : tab })
          }
          by={sources}
          actions={
            sourceTab === 'utm' && (
              <Segmented<UtmTag>
                label="UTM tag"
                size="xs"
                value={sources as UtmTag}
                onChange={(tag) => set({ sources: tag })}
                options={UTM_TAGS}
              />
            )
          }
          {...scope}
        />
        <BreakdownCard
          title="Countries"
          tabs={[{ value: 'country', label: 'Countries' }]}
          tab="country"
          onTab={() => undefined}
          by="country"
          {...scope}
        />
        <BreakdownCard
          title="Devices"
          tabs={[
            { value: 'device', label: 'Devices' },
            { value: 'browser', label: 'Browsers' },
            { value: 'os', label: 'OS' },
          ]}
          tab={search.tech ?? 'device'}
          onTab={(tech) => set({ tech: tech === 'device' ? undefined : tech })}
          by={search.tech ?? 'device'}
          {...scope}
        />
      </div>
    </>
  );
}

/** Visitors on the site now: a page view in the last five minutes. */
function Live({ count }: { count: number }) {
  return (
    <span
      title="Visitors with a page view in the last 5 minutes"
      className="inline-flex h-7 items-center gap-2 rounded-md border border-border-strong bg-background px-2.5 text-[13px] tabular"
    >
      <span aria-hidden className="relative flex size-2">
        {count > 0 && (
          <span className="absolute inline-flex size-full animate-ping rounded-full bg-ok-mark opacity-60 motion-reduce:animate-none" />
        )}
        <span
          className={cn('relative inline-flex size-2 rounded-full', count > 0 ? 'bg-ok-mark' : 'bg-subtle')}
        />
      </span>
      {countOf(count, 'visitor', 'visitors')} online
    </span>
  );
}

function Figures({ summary, waiting }: { summary: AnalyticsResponse | undefined; waiting: boolean }) {
  if (!summary) return <Skeleton aria-busy className="h-[106px] rounded-xl" />;
  const { totals: t, previous: p, series } = summary;
  return (
    <Stats className={cn('transition-opacity', waiting && 'opacity-70')}>
      <Stat
        label="Visitors"
        value={fmtNum(t.visitors)}
        trend={<Sparkline values={series.map((s) => s.visitors)} width={72} height={26} />}
        note={<Delta now={t.visitors} before={p.visitors} better="up" />}
      />
      <Stat
        label="Page views"
        value={fmtNum(t.views)}
        trend={<Sparkline values={series.map((s) => s.views)} width={72} height={26} />}
        note={<Delta now={t.views} before={p.views} better="up" />}
      />
      <Stat
        label="Sessions"
        value={fmtNum(t.sessions)}
        note={<Delta now={t.sessions} before={p.sessions} better="up" />}
      />
      <Stat
        label="Bounce rate"
        value={fmtPct(bounceRate(t), 0)}
        note={<Delta now={bounceRate(t)} before={bounceRate(p)} better="down" />}
      />
      <Stat
        label="Time per session"
        value={fmtSpan(sessionTime(t))}
        note={<Delta now={sessionTime(t)} before={sessionTime(p)} better="up" />}
      />
    </Stats>
  );
}

const CHART_HEIGHT = 240;

function Chart({
  summary,
  figure,
  waiting,
}: {
  summary: AnalyticsResponse | undefined;
  figure: ChartFigure;
  waiting: boolean;
}) {
  const data = useMemo(
    () =>
      summary && {
        timestamps: summary.series.map((s) => Date.parse(s.t)),
        series: [
          {
            key: figure,
            label: FIGURES.find((f) => f.value === figure)!.label,
            color: 'var(--chart-1)',
            values: summary.series.map((s) => s[figure]),
          },
        ],
      },
    [summary, figure],
  );
  if (!summary || !data) return <Skeleton aria-busy style={{ height: CHART_HEIGHT }} />;
  if (summary.series.length === 0)
    return (
      <div style={{ height: CHART_HEIGHT }} className="grid place-items-center">
        <EmptyState title="No page views in this range" />
      </div>
    );
  return (
    <div className={cn('transition-opacity', waiting && 'opacity-70')}>
      <TimeChart
        timestamps={data.timestamps}
        stepMs={resMs(summary.res)}
        series={data.series}
        kind="bar"
        format={fmtNum}
        height={CHART_HEIGHT}
        minTop={4}
        ariaLabel={`${data.series[0]!.label} over time`}
      />
    </div>
  );
}
