/**
 * Cost per day from Cost Explorer, as bars. Its days are UTC
 * dates, so the chart reads them in UTC whatever the viewer's time zone (a day
 * drawn in local time would start the evening before), and it draws no
 * deployment markers, which mean nothing at a day's scale: it marks where the
 * latest day's month starts, which “so far this month” counts from. The latest day is
 * partial, and drawn so. It has no legend: the page's own list of what each
 * series came to names them.
 */
import type { Html } from 'effect/ui/html';
import { monthName } from '#domain/format';
import { intervalsFor, linearAxis, roomFor } from './axis.ts';
import { ChartEmpty } from './Legend.ts';
import { PLOT_TOP_PX } from './overlay.ts';
import { TimeChart, X_AXIS_PX } from './TimeChart.ts';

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
    readonly height: number;
    /** The series to bring forward, the others faint (`TimeChartArgs.highlight`). */
    readonly highlight?: string | undefined;
    /** Names each series at the end of the last day's bar, where its part of the bar is. */
    readonly ends?: boolean | undefined;
  },
) => {
  const { height } = options;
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
    return ChartEmpty(h, { height, message: 'No cost recorded yet' });
  }
  const chart = h.div.class('flex min-w-0 flex-1 flex-col').children(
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
        markers: monthStart(dates),
        parted: true,
        ...(options.highlight === undefined ? {} : { highlight: options.highlight }),
        utc: true,
        // The latest day is still being counted (Cost Explorer's figures for it are partial): its bar
        // is hatched and its tooltip says "so far", as every chart's last bucket does.
        now: (timestamps.at(-1) ?? 0) + DAY / 2,
        zoomable: false,
      },
      { empty: 'No cost recorded yet' },
    ),
  );
  if (options.ends !== true) return chart;
  return h.div.class('cost-ended').children(
    chart,
    h.div
      .key('ends')
      .class('cost-ends')
      .attr('aria-hidden', 'true')
      .children(
        endsOf(series, height).map(({ key, label, y }) =>
          h.span
            .key(key)
            .attr('data-on', options.highlight === key ? '' : undefined)
            .style({ top: `${y.toFixed(1)}px` })
            .children(label),
        ),
      ),
  );
};

/** Where the last day's month started, when an earlier month is in view too. */
const monthStart = (dates: ReadonlyArray<string>) => {
  const month = dates.at(-1)?.slice(0, 7);
  const first = dates.find((date) => date.slice(0, 7) === month);
  if (first === undefined || first === dates[0]) return [];
  const ts = Date.parse(`${first}T00:00:00Z`);
  const label = monthName(ts);
  return [{ ts, label, detail: `${label} starts`, day: true }];
};

/** The room a name takes, and so how near another it may come. */
const NAME_PX = 14;

/**
 * Where each series' part of the last bar is, px from the chart's top, the topmost first, moved apart to be
 * read.
 */
const endsOf = (
  series: ReadonlyArray<{
    readonly key: string;
    readonly label: string;
    readonly values: ReadonlyArray<number | null>;
  }>,
  height: number,
) => {
  const days = series[0]?.values.length ?? 0;
  const at = (i: number) => series.map((s) => Math.max(s.values[i] ?? 0, 0));
  const most = Math.max(...Array.from({ length: days }, (_, i) => at(i).reduce((n, v) => n + v, 0)));
  // As `TimeChart` draws it: the plot between the room above it and the dates under it.
  const plot = height - X_AXIS_PX - PLOT_TOP_PX;
  const { domain } = linearAxis(most, {
    integer: false,
    intervals: intervalsFor(plot),
    room: roomFor(plot),
  });
  let below = 0;
  const ends = at(days - 1)
    .map((v, i) => {
      const y = PLOT_TOP_PX + plot * (1 - (below + v / 2) / (domain[1] || 1));
      below += v;
      return { key: series[i]!.key, label: series[i]!.label, y };
    })
    .toReversed();
  for (const [i, end] of ends.entries()) if (i > 0) end.y = Math.max(end.y, ends[i - 1]!.y + NAME_PX);
  const floor = PLOT_TOP_PX + plot - NAME_PX / 2;
  for (const [i, end] of [...ends.entries()].toReversed())
    end.y = Math.min(end.y, i === ends.length - 1 ? floor : ends[i + 1]!.y - NAME_PX);
  return ends;
};
