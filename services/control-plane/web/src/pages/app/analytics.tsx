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
import { BreakdownCard, DeviceSplit } from '../../components/analytics/breakdown.tsx';
import { FilterBar } from '../../components/analytics/filters.tsx';
import { ChartLegend, ChartSkeleton, LEGEND_SLOT_PX } from '../../components/charts/frame.tsx';
import { TimeChart } from '../../components/charts/time-chart.tsx';
import { Delta } from '../../components/delta.tsx';
import {
  Loaded,
  LoadError,
  PageHeader,
  Panel,
  Stat,
  Stats,
  StatsError,
  StatsLoading,
} from '../../components/page.tsx';
import { Segmented } from '../../components/ui/segmented.tsx';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '../../components/ui/select.tsx';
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
import { viewResolution } from '../../lib/view.ts';
import { analyticsRoute } from '../../router.tsx';

type ChartFigure = 'visitors' | 'views' | 'sessions';

const FIGURES: ReadonlyArray<{ value: ChartFigure; label: string }> = [
  { value: 'visitors', label: 'Visitors' },
  { value: 'views', label: 'Page views' },
  { value: 'sessions', label: 'Sessions' },
];

type Sources = 'channel' | 'referrer' | 'utm_source' | 'utm_medium' | 'utm_campaign';
type Tech = 'browser' | 'os';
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
  return <Analytics app={app} stage={stage} />;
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

  // The page's buckets, as every chart of the range draws them (30 minutes for a day); the
  // Overview's visitors read the same, so the two share one request.
  const res = viewResolution(time.search, time.window.to);
  const atom = summaryAtom({ app, stage, time: time.search, res, f: filters });
  useAutoRefresh(atom, time.search.from === undefined);
  const result = useSticky(useAtomValue(atom));
  const summary = AsyncResult.isSuccess(result) ? result.value : undefined;

  const figure = search.chart ?? 'visitors';
  const sources: Sources = search.sources ?? 'channel';
  const sourceTab: SourceTab = sources.startsWith('utm_') ? 'utm' : (sources as 'channel' | 'referrer');
  // Devices have a card of their own; a link from before still opens Browsers.
  const tech: Tech = search.tech === 'os' ? 'os' : 'browser';
  const scope = { app, stage, time: time.search, filters, onFilter };

  return (
    <>
      <PageHeader
        title="Analytics"
        description="Visitors and page views, measured in the browsers that load this stage’s pages."
        actions={
          summary ? (
            <Live count={summary.live} />
          ) : (
            // Its place, while the count loads: on a phone the actions sit under the title.
            AsyncResult.isInitial(result) && <Skeleton aria-busy className="h-7 w-36 rounded-md" />
          )
        }
      />
      <FilterBar
        filters={filters}
        onRemove={(dim) => set({ f: filterSearch(withoutFilter(filters, dim)) })}
        onClear={() => set({ f: undefined })}
        source={summary?.source}
        sampled={summary?.sampled}
      />
      <Loaded
        result={result}
        loading={<StatsLoading count={5} />}
        renderFailure={(error) => <StatsError error={error} />}
      >
        {(s) => <Figures summary={s} />}
      </Loaded>
      <Panel
        title={FIGURES.find((f) => f.value === figure)?.label}
        // The buckets of the answer on screen (a held one keeps its own until the new one arrives).
        description={`Per ${bucketWord(summary?.res ?? res)}`}
        actions={
          <Segmented<ChartFigure>
            label="Chart"
            value={figure}
            onChange={(chart) => set({ chart: chart === 'visitors' ? undefined : chart })}
            options={FIGURES}
          />
        }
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
          {(s) => <Chart summary={s} figure={figure} />}
        </Loaded>
      </Panel>
      {/* Side by side, a pair is as tall as the longer card's rows (up to eight, then "Show all"); the
          devices' few values take a split bar, so Countries' list sits beside two short cards. */}
      <div className="grid grid-cols-1 gap-4 @min-[52rem]:grid-cols-2">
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
              <Select
                items={[...UTM_TAGS]}
                value={sources}
                onValueChange={(tag) => tag && set({ sources: tag })}
              >
                <SelectTrigger size="sm" aria-label="UTM tag">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {UTM_TAGS.map((t) => (
                    <SelectItem key={t.value} value={t.value}>
                      {t.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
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
        <div className="flex min-w-0 flex-col gap-4">
          <DeviceSplit {...scope} />
          <BreakdownCard<Tech>
            title="Browsers and OS"
            tabs={[
              { value: 'browser', label: 'Browsers' },
              { value: 'os', label: 'OS' },
            ]}
            tab={tech}
            onTab={(next) => set({ tech: next === 'browser' ? undefined : next })}
            by={tech}
            // Five, so the two cards together stand as tall as Countries' eight.
            shown={5}
            className="flex-1"
            {...scope}
          />
        </div>
      </div>
    </>
  );
}

/** Visitors on the site now: a page view in the last five minutes. */
function Live({ count }: { count: number }) {
  return (
    <span
      title="Visitors with a page view in the last 5 minutes"
      className="inline-flex h-7 animate-fade-in items-center gap-2 rounded-md border border-border-strong bg-background px-2.5 text-[13px] whitespace-nowrap tabular"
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

/** No sparklines: the chart under them draws these over time, at a size that reads. */
function Figures({ summary }: { summary: AnalyticsResponse }) {
  const { totals: t, previous: p } = summary;
  return (
    <Stats>
      <Stat
        label="Visitors"
        value={fmtNum(t.visitors)}
        note={<Delta now={t.visitors} before={p.visitors} better="up" />}
      />
      <Stat
        label="Page views"
        value={fmtNum(t.views)}
        note={<Delta now={t.views} before={p.views} better="up" />}
      />
      <Stat
        label="Sessions"
        value={fmtNum(t.sessions)}
        note={<Delta now={t.sessions} before={p.sessions} better="up" />}
      />
      <Stat
        label="Bounce rate"
        value={fmtPct(bounceRate(t))}
        note={<Delta points now={bounceRate(t)} before={bounceRate(p)} better="down" />}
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

const EMPTY: Record<ChartFigure, string> = {
  visitors: 'No visitors in this range',
  views: 'No page views in this range',
  sessions: 'No sessions in this range',
};

function Chart({ summary, figure }: { summary: AnalyticsResponse; figure: ChartFigure }) {
  const data = useMemo(
    () => ({
      timestamps: summary.series.map((s) => Date.parse(s.t)),
      series: [
        {
          key: figure,
          label: FIGURES.find((f) => f.value === figure)!.label,
          color: 'var(--chart-1)',
          values: summary.series.map((s) => s[figure]),
        },
      ],
    }),
    [summary, figure],
  );
  return (
    <div className="min-w-0">
      {/* One series, named by the title: the legend's line is kept, as every chart keeps it. */}
      <ChartLegend items={[]} line={false} />
      <TimeChart
        timestamps={data.timestamps}
        stepMs={resMs(summary.res)}
        series={data.series}
        kind="bar"
        format={fmtNum}
        height={CHART_HEIGHT}
        minTop={4}
        empty={EMPTY[figure]}
        ariaLabel={`${data.series[0]!.label} over time`}
      />
    </div>
  );
}
