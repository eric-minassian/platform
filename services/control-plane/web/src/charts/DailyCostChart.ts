/**
 * Cost per day from Cost Explorer, as bars with their legend. Its days are UTC
 * dates, so the chart reads them in UTC whatever the viewer's time zone (a day
 * drawn in local time would start the evening before), and it draws no
 * deployment markers, which mean nothing at a day's scale.
 */
import type { Html } from 'effect/ui/html';
import { ChartLegend, LEGEND_SLOT_PX } from './Legend.ts';
import { TimeChart } from './TimeChart.ts';

const DAY = 86_400_000;

export interface CostSeries {
  readonly key: string;
  readonly label: string;
  readonly color: string;
  readonly days: ReadonlyArray<{ readonly date: string; readonly usd: number }>;
}

export const DailyCostChart = <M>(
  h: Html.H<M>,
  options: {
    readonly series: ReadonlyArray<CostSeries>;
    readonly ariaLabel: string;
    readonly height?: number | undefined;
  },
) => {
  const height = options.height ?? 200;
  const dates = [...new Set(options.series.flatMap((s) => s.days.map((d) => d.date)))].toSorted();
  const timestamps = dates.map((d) => Date.parse(`${d}T00:00:00Z`));
  const series = options.series.map((s) => {
    const byDate = new Map(s.days.map((d) => [d.date, d.usd]));
    return {
      key: s.key,
      label: s.label,
      color: s.color,
      counts: true,
      values: dates.map((d) => byDate.get(d) ?? null),
    };
  });
  if (timestamps.length === 0) {
    return h.div
      .class('chart-empty')
      .style({ height: `${height + LEGEND_SLOT_PX}px` })
      .children('No cost recorded yet');
  }
  return h.div.class('flex min-w-0 flex-col').children(
    ChartLegend(h, {
      items: series.map((s) => ({ id: s.key, label: s.label, color: s.color })),
      line: false,
    }),
    TimeChart(
      h,
      {
        timestamps,
        stepMs: DAY,
        series,
        kind: 'bar',
        unit: 'usd',
        log: false,
        height,
        ariaLabel: options.ariaLabel,
        markers: [],
        utc: true,
        now: (timestamps.at(-1) ?? 0) + DAY,
        zoomable: false,
      },
      { empty: 'No cost recorded yet' },
    ),
  );
};
