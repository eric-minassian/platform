/**
 * A time chart of an endpoint's own points (`{ ts, ...counts }` at the
 * answer's `res`), for pages whose figures and chart come from one answer:
 * email, realtime and the edge floor. These endpoints keep minutes, hours or
 * days, so bars too dense for the width merge into wider buckets: counts
 * summed, rates at their peak. Buckets wider than the page's other charts'
 * (an hour where they take 30 minutes) say so in the legend's line.
 */
import { QUERY_RESOLUTION_MS, type QueryResolution } from '@ericminassian/platform-core';
import type { Html } from 'effect/ui/html';
import type { TimeSearch } from '#domain/time';
import { resolutionOf } from '#domain/view';
import { ChartLegend, LEGEND_SLOT_PX } from './Legend.ts';
import type { ChartMarker } from './overlay.ts';
import { TimeChart, type TimeChartKind, type Zoomed } from './TimeChart.ts';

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
    readonly kind: TimeChartKind;
    /** The values' unit (`formatterFor`): `count`, `ms`, `percent`. */
    readonly unit: string;
    readonly height?: number | undefined;
    readonly minTop?: number | undefined;
    readonly threshold?: { readonly value: number; readonly label: string } | undefined;
    readonly merge?: 'sum' | 'peak' | undefined;
    /** Stacked bars: the tooltip's name for a bar's whole, e.g. "Sent". */
    readonly totalLabel?: string | undefined;
    readonly ariaLabel: string;
    readonly empty?: string | undefined;
    /** The page's window, for the axis's ends and whether these buckets are wider than its charts'. */
    readonly time: TimeSearch;
    readonly window: { readonly from: number; readonly to: number };
    /** Now, as the answer was read. */
    readonly now: number;
    readonly utc: boolean;
    readonly markers?: ReadonlyArray<ChartMarker> | undefined;
    readonly onZoom?: ((zoomed: Zoomed) => M) | undefined;
  },
) => {
  const height = options.height ?? 200;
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
    return h.div
      .class('chart-empty')
      .style({ height: `${height + LEGEND_SLOT_PX}px` })
      .children(empty);
  }
  const wider = stepMs > QUERY_RESOLUTION_MS[resolutionOf(options.time)];
  return h.div.class('flex min-w-0 flex-col').children(
    ChartLegend(h, {
      items: series.map((s) => ({ id: s.key, label: s.label, color: s.color })),
      line: options.kind === 'line',
      notes: wider ? [bucketsOf(stepMs)] : undefined,
    }),
    TimeChart(
      h,
      {
        timestamps: options.points.map((p) => Date.parse(p.ts)),
        stepMs,
        series,
        kind: options.kind,
        unit: options.unit,
        log: false,
        height,
        ...(options.minTop === undefined ? {} : { minTop: options.minTop }),
        ...(options.threshold === undefined ? {} : { threshold: options.threshold }),
        merge,
        ...(options.totalLabel === undefined ? {} : { totalLabel: options.totalLabel }),
        ariaLabel: options.ariaLabel,
        markers: options.markers ?? [],
        utc: options.utc,
        window: options.window,
        now: options.now,
        zoomable: options.onZoom !== undefined,
      },
      { empty, onZoom: options.onZoom },
    ),
  );
};
