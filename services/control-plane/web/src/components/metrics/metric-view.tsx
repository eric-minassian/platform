/**
 * Draws an explorer view (`MetricsView`): its queries' series and its
 * expressions, as lines, stacked areas or bars, or a latency heatmap, and
 * the same lines summed up in a table. The Overview, the Metrics explorer
 * and alert previews all draw through it, so a chart means the same thing
 * everywhere.
 *
 * Series of different units never share an axis: each unit gets its own
 * chart, stacked one under another.
 */
import { useAtomValue } from '@effect/atom-react';
import type {
  MetricsView,
  NamedSeriesQuery,
  QueryResolution,
  SeriesResponse,
} from '@ericminassian/platform-core';
import { AsyncResult, Atom } from 'effect/reactivity';
import { type ReactNode, useMemo } from 'react';
import { family, seriesAtom } from '../../data/atoms.ts';
import { isStandIn, useAutoRefresh, useSticky, useTime } from '../../lib/hooks.ts';
import { formatterFor, isAdditive, type ResolvedLine, summarize, unitLabel } from '../../lib/series.ts';
import type { TimeSearch } from '../../lib/time.ts';
import { cn } from '../../lib/utils.ts';
import { plainQuery, type ResolvedView, resolveView, viewResolution } from '../../lib/view.ts';
import { HeldWindow, heldFade, useChartGroup } from '../charts/chart-group.tsx';
import {
  ChartEmpty,
  ChartLegend,
  ChartSkeleton,
  LEGEND_SLOT_PX,
  type LegendItem,
  sentence,
} from '../charts/frame.tsx';
import { LatencyHeatmap } from '../charts/heatmap.tsx';
import { type ChartSeries, seriesMarks, TimeChart } from '../charts/time-chart.tsx';
import { columns, DataTable } from '../data-table.tsx';
import { EmptyState, ErrorNotice, Loading, LoadError } from '../page.tsx';

interface ViewKey {
  readonly app: string;
  readonly stage: string;
  readonly time: TimeSearch;
  readonly res: QueryResolution;
  readonly queries: readonly NamedSeriesQuery[];
}

/**
 * Every query of a view, answered together (the first failure fails the view).
 * Refreshing the view refreshes its queries: a derived atom's own refresh would
 * only read their cached answers again.
 */
const viewAtom = family((k: ViewKey) => {
  const queries = k.queries.map((q) =>
    seriesAtom({ app: k.app, stage: q.stage ?? k.stage, time: k.time, res: k.res, query: plainQuery(q) }),
  );
  return Atom.readable(
    (get) => AsyncResult.all(queries.map((q) => get(q))),
    (refresh) => {
      for (const q of queries) refresh(q);
    },
  );
});

/** A view's answers, with its loading and error states. */
function ViewResult({
  view,
  app,
  stage,
  time,
  res: fixedRes,
  className,
  loading,
  children,
}: {
  view: MetricsView;
  app: string;
  stage: string;
  time: TimeSearch;
  res: QueryResolution | undefined;
  className?: string | undefined;
  loading?: ReactNode;
  children: (responses: readonly SeriesResponse[]) => ReactNode;
}) {
  // The page's now, as the figures beside the chart read it, so both ask for the same buckets and share reads.
  const now = useTime().window.to;
  const res = fixedRes ?? viewResolution(time, now);
  const atom = viewAtom({ app, stage, time, res, queries: view.queries });
  useAutoRefresh(atom, time.from === undefined);
  // Another window or query keeps the last chart, dimmed, until its own answer arrives.
  const result = useSticky(useAtomValue(atom));
  const stale = isStandIn(result);
  // An answer standing in for another window's keeps drawing the window it was read for.
  return AsyncResult.match(result, {
    onInitial: () => loading ?? <Loading className={className} />,
    // A refresh that fails keeps the last answer (the top bar says the API is failing).
    onFailure: ({ cause, previousSuccess }) =>
      previousSuccess._tag === 'Some' ? (
        <HeldWindow held={false}>
          <div className={cn('min-w-0', className)}>{children(previousSuccess.value.value)}</div>
        </HeldWindow>
      ) : (
        <LoadError error={cause} className={className} />
      ),
    onSuccess: ({ value }) => (
      <HeldWindow held={stale}>
        <div aria-busy={stale || undefined} className={cn('min-w-0', heldFade(stale), className)}>
          {children(value)}
        </div>
      </HeldWindow>
    ),
  });
}

export function MetricView({
  view,
  app,
  stage,
  time,
  height = 200,
  legend = true,
  className,
  res,
  empty,
}: {
  view: MetricsView;
  app: string;
  stage: string;
  time: TimeSearch;
  height?: number;
  legend?: boolean;
  className?: string;
  /** Buckets of this size instead of the window's default (an alert rule's window). */
  res?: QueryResolution | undefined;
  /** What an empty chart says, e.g. "No runs in this range". */
  empty?: string | undefined;
}) {
  // The legend's line is part of the chart's height, loaded or not, so nothing below it moves.
  const slot = legend && view.chart !== 'heatmap' ? LEGEND_SLOT_PX : 0;
  return (
    <div className={cn('min-w-0', className)}>
      <ViewResult
        view={view}
        app={app}
        stage={stage}
        time={time}
        res={res}
        loading={<ChartSkeleton height={height + slot} />}
      >
        {(responses) => (
          <ViewBody view={view} responses={responses} height={height} legend={legend} empty={empty} />
        )}
      </ViewResult>
    </div>
  );
}

/** What's wrong with the view's expressions: above its chart. */
function Errors({ resolved }: { resolved: ResolvedView }) {
  return resolved.errors.map((e) => <ErrorNotice key={e} error={e} />);
}

/**
 * How the answers differ from what was asked (wider buckets, groups cut),
 * under a chart without a legend's line to hold them (a heatmap, an empty
 * chart): under it, so a note doesn't push one chart's plot below its neighbor's.
 */
function Notes({ resolved }: { resolved: ResolvedView }) {
  return (
    resolved.notes.length > 0 && (
      <p className="text-xs text-muted-foreground">{resolved.notes.map(sentence).join(' ')}</p>
    )
  );
}

function ViewBody({
  view,
  responses,
  height,
  legend,
  empty,
}: {
  view: MetricsView;
  responses: readonly SeriesResponse[];
  height: number;
  legend: boolean;
  empty: string | undefined;
}) {
  const now = useChartGroup().window?.to;
  const resolved = useMemo(() => resolveView(view, responses, now), [view, responses, now]);

  if (view.chart === 'heatmap') {
    if (!resolved.histogram?.response.histogram) {
      return (
        <EmptyState title="Nothing to draw as a heatmap">
          A heatmap shows a latency or job duration query with the histogram statistic.
        </EmptyState>
      );
    }
    return (
      <div className="flex flex-col gap-2">
        <Errors resolved={resolved} />
        <LatencyHeatmap
          timestamps={resolved.timestamps}
          stepMs={resolved.stepMs}
          histogram={resolved.histogram.response.histogram}
          height={height}
          ariaLabel="Latency distribution"
        />
        <Notes resolved={resolved} />
      </div>
    );
  }

  if (resolved.lines.length === 0) {
    return (
      <div className="flex flex-col gap-2">
        <Errors resolved={resolved} />
        <ChartEmpty height={height + (legend ? LEGEND_SLOT_PX : 0)}>
          {empty ?? 'No data in this range'}
        </ChartEmpty>
        <Notes resolved={resolved} />
      </div>
    );
  }

  // One chart per unit: different units never share an axis.
  const units = [...new Set(resolved.lines.map((l) => l.unit))];
  const kind = view.chart;
  const each = units.length > 1 ? Math.max(120, Math.round(height / units.length)) : height;
  const seriesOf = (l: ResolvedLine): ChartSeries => ({
    key: l.id,
    label: l.label,
    color: l.color,
    values: l.values,
    samples: l.samples,
    counts: l.additive,
  });
  // The legend names what's drawn, each by its mark (dots for a series drawn only as dots): a series
  // with nothing to draw (a quiet app's p99) is left to the note under the chart.
  const items: LegendItem[] = resolved.lines.flatMap((l) => {
    const marks = seriesMarks(seriesOf(l), kind);
    return marks.line ? [l] : marks.dots ? [{ ...l, mark: 'dot' as const }] : [];
  });
  return (
    <div className="flex flex-col gap-3">
      <Errors resolved={resolved} />
      {/* One line, whatever the series: charts in a row start their plots level. */}
      {legend && (
        <div className="-mb-3">
          <ChartLegend
            items={items}
            line={kind === 'line'}
            of={resolved.lines.length}
            notes={resolved.notes}
          />
        </div>
      )}
      {units.map((unit, i) => {
        const lines = resolved.lines.filter((l) => l.unit === unit);
        const series = lines.map(seriesOf);
        return (
          <div key={unit} className="min-w-0">
            {units.length > 1 && <p className="mb-1 text-xs text-muted-foreground">{unitLabel(unit)}</p>}
            <TimeChart
              timestamps={resolved.timestamps}
              stepMs={resolved.stepMs}
              series={series}
              kind={kind}
              format={formatterFor(unit)}
              log={view.scale === 'log'}
              height={each}
              minTop={unit === 'percent' ? 1 : undefined}
              empty={empty}
              threshold={
                i === 0 && view.threshold !== undefined
                  ? { value: view.threshold, label: 'Threshold' }
                  : undefined
              }
              ariaLabel={lines.map((l) => l.label).join(', ')}
            />
          </div>
        );
      })}
      {!legend && <Notes resolved={resolved} />}
    </div>
  );
}

interface SummaryRow {
  readonly line: ResolvedLine;
  readonly avg: number | null;
  readonly min: number | null;
  readonly max: number | null;
  readonly last: number | null;
  /** Only for counts and sums: an average's total means nothing. */
  readonly total: number | null;
}

const sum = columns<SummaryRow>();
const fmtOf = (row: SummaryRow, v: number | null) => (v === null ? '—' : formatterFor(row.line.unit)(v));
const figure = (key: 'avg' | 'min' | 'max' | 'last' | 'total', header: string) =>
  sum.accessor((r) => r[key] ?? -Infinity, {
    id: key,
    header,
    meta: { numeric: true },
    cell: ({ row }) => fmtOf(row.original, row.original[key]),
  });

const summaryColumns = sum.columns([
  sum.accessor((r) => r.line.label, {
    id: 'series',
    header: 'Series',
    cell: ({ row }) => (
      <span className="flex max-w-[32rem] min-w-0 items-center gap-2">
        <span
          aria-hidden
          className="h-0.5 w-3 shrink-0 rounded-full"
          style={{ background: row.original.line.color }}
        />
        <span className="truncate">{row.original.line.label}</span>
      </span>
    ),
  }),
  figure('avg', 'Average'),
  figure('min', 'Min'),
  figure('max', 'Max'),
  figure('last', 'Latest'),
  figure('total', 'Total'),
]);

/** Each line of a view summed up over the window: average, extremes, latest and total. */
export function MetricSummary({
  view,
  app,
  stage,
  time,
}: {
  view: MetricsView;
  app: string;
  stage: string;
  time: TimeSearch;
}) {
  return (
    <ViewResult
      view={view}
      app={app}
      stage={stage}
      time={time}
      res={undefined}
      loading={<Loading rows={3} />}
    >
      {(responses) => <SummaryTable view={view} responses={responses} />}
    </ViewResult>
  );
}

function SummaryTable({ view, responses }: { view: MetricsView; responses: readonly SeriesResponse[] }) {
  const rows = useMemo(
    () =>
      resolveView(view, responses).lines.map((line): SummaryRow => {
        const s = summarize(line.values);
        const additive = view.queries.some((q) => line.id.startsWith(`${q.id}:`) && isAdditive(q));
        return { line, avg: s.avg, min: s.min, max: s.max, last: s.last, total: additive ? s.total : null };
      }),
    [view, responses],
  );
  return (
    <DataTable
      columns={summaryColumns}
      data={rows}
      getRowId={(r) => r.line.id}
      dense
      empty={<EmptyState title="No data in this range" />}
    />
  );
}
