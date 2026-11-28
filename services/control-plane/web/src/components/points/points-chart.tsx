/**
 * A time chart of an endpoint's own points (`{ ts, ...counts }` at the
 * answer's `res`), for pages whose figures and chart come from one answer:
 * email, realtime and the edge floor. Drawn by `TimeChart`, so it
 * shares the page's cursor, markers and zoom with every other chart. These
 * endpoints keep minutes, hours or days, so bars too dense for the width
 * merge into wider buckets here: counts summed, rates at their peak. Buckets
 * wider than the page's other charts' (an hour where they take 30 minutes)
 * say so in the legend's line.
 */
import { QUERY_RESOLUTION_MS, type QueryResolution } from '@ericminassian/platform-core';
import { useMemo } from 'react';
import { useTime } from '../../lib/hooks.ts';
import { viewResolution } from '../../lib/view.ts';
import { ChartEmpty, ChartLegend, LEGEND_SLOT_PX } from '../charts/frame.tsx';
import { TimeChart, type TimeChartKind } from '../charts/time-chart.tsx';

/** A bucket size in words: `1-hour buckets`. */
function bucketsOf(stepMs: number): string {
  const [n, unit] =
    stepMs % 86_400_000 === 0
      ? [stepMs / 86_400_000, 'day']
      : stepMs % 3_600_000 === 0
        ? [stepMs / 3_600_000, 'hour']
        : [stepMs / 60_000, 'minute'];
  return `${n}-${unit} buckets`;
}

export interface PointSeries<K extends string> {
  readonly key: K;
  readonly label: string;
  readonly color: string;
}

export function PointsChart<K extends string>({
  points,
  res,
  series,
  kind,
  format,
  height = 200,
  minTop,
  threshold,
  merge = 'sum',
  totalLabel,
  ariaLabel,
  empty = 'No data in this range',
}: {
  points: ReadonlyArray<{ readonly ts: string } & Readonly<Record<K, unknown>>>;
  res: QueryResolution;
  series: readonly PointSeries<K>[];
  kind: TimeChartKind;
  format: (value: number) => string;
  height?: number;
  minTop?: number;
  threshold?: { readonly value: number; readonly label: string };
  merge?: 'sum' | 'peak';
  /** Stacked bars: the tooltip's name for a bar's whole, e.g. "Sent". */
  totalLabel?: string;
  ariaLabel: string;
  empty?: string;
}) {
  const timestamps = useMemo(() => points.map((p) => Date.parse(p.ts)), [points]);
  const lines = useMemo(
    () =>
      series.map((s) => ({
        key: s.key,
        id: s.key,
        label: s.label,
        color: s.color,
        // Summed when merged, so counts.
        counts: merge === 'sum',
        values: points.map((p) => {
          const v = p[s.key];
          return typeof v === 'number' && Number.isFinite(v) ? v : null;
        }),
      })),
    [points, series, merge],
  );
  const time = useTime();
  const stepMs = QUERY_RESOLUTION_MS[res];
  const wider = stepMs > QUERY_RESOLUTION_MS[viewResolution(time.search, time.window.to)];
  if (points.length === 0) return <ChartEmpty height={height + LEGEND_SLOT_PX}>{empty}</ChartEmpty>;
  return (
    <div className="flex min-w-0 flex-col">
      <ChartLegend items={lines} line={kind === 'line'} notes={wider ? [bucketsOf(stepMs)] : undefined} />
      <TimeChart
        timestamps={timestamps}
        stepMs={stepMs}
        series={lines}
        kind={kind}
        format={format}
        height={height}
        minTop={minTop}
        threshold={threshold}
        merge={merge}
        totalLabel={totalLabel}
        empty={empty}
        ariaLabel={ariaLabel}
      />
    </div>
  );
}
