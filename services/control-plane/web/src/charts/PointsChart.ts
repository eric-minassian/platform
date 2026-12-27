/**
 * Bars over time of an endpoint's own points (`{ ts, ...counts }` at the
 * answer's `res`), for pages whose figures and chart come from one answer:
 * email, the edge floor and a map's wires. These endpoints keep minutes, hours or
 * days, so those too dense for the width merge into wider buckets: counts
 * summed, rates at their peak. Buckets wider than the page's other charts'
 * (an hour where they take 30 minutes) say so in the legend's line.
 */
import { QUERY_RESOLUTION_MS, type QueryResolution } from '@ericminassian/platform-core';
import type { Html } from 'effect/ui/html';
import type { TimeSearch } from '#domain/time';
import { resolutionOf } from '#domain/view';
import { ChartEmpty, ChartLegend, LEGEND_SLOT_PX } from './Legend.ts';
import { referenceItems, TimeChart, type TimeChartArgs } from './TimeChart.ts';

/** A bucket size in words: `1-hour buckets`. */
export function bucketsOf(stepMs: number): string {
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

export const PointsChart = <M, K extends string>(
  h: Html.H<M>,
  options: {
    readonly points: ReadonlyArray<{ readonly ts: string } & Readonly<Record<K, unknown>>>;
    readonly res: QueryResolution;
    readonly series: ReadonlyArray<PointSeries<K>>;
    /** The values' unit (`formatterFor`): `count`, `ms`, `percent`. */
    readonly unit: string;
    readonly height: number;
    readonly threshold?: { readonly value: number; readonly label: string } | undefined;
    readonly merge?: 'sum' | 'peak' | undefined;
    readonly ariaLabel: string;
    readonly empty?: string | undefined;
    /** Its title names the buckets, so no note does. */
    readonly titled?: boolean | undefined;
    /** The page's window, for the axis's ends and whether these buckets are wider than its charts'. */
    readonly time: TimeSearch;
    readonly window: { readonly from: number; readonly to: number };
    /** Now, as the answer was read. */
    readonly now: number;
    readonly utc: boolean;
  },
) => {
  const { height } = options;
  const empty = options.empty ?? 'No data in this range';
  const merge = options.merge ?? 'sum';
  const stepMs = QUERY_RESOLUTION_MS[options.res];
  const series = options.series.map((s) => ({
    key: s.key,
    label: s.label,
    color: s.color,
    // Summed when merged, so counts.
    counts: merge === 'sum',
    values: options.points.map((p) => {
      const v = p[s.key];
      return typeof v === 'number' && Number.isFinite(v) ? v : null;
    }),
  }));
  if (options.points.length === 0) {
    return ChartEmpty(h, { height: height + LEGEND_SLOT_PX, message: empty });
  }
  const noted = !options.titled && stepMs > QUERY_RESOLUTION_MS[resolutionOf(options.time)];
  const args: TimeChartArgs = {
    timestamps: options.points.map((p) => Date.parse(p.ts)),
    stepMs,
    series,
    kind: 'bar',
    unit: options.unit,
    log: false,
    height,
    ...(options.threshold === undefined ? {} : { threshold: options.threshold }),
    merge,
    ariaLabel: options.ariaLabel,
    markers: [],
    utc: options.utc,
    window: options.window,
    now: options.now,
    zoomable: false,
  };
  return h.div.class('flex min-w-0 flex-col').children(
    ChartLegend(h, {
      items: [...series.map((s) => ({ id: s.key, label: s.label, color: s.color })), ...referenceItems(args)],
      line: false,
      notes: noted ? [bucketsOf(stepMs)] : undefined,
    }),
    TimeChart(h, args, { empty }),
  );
};
