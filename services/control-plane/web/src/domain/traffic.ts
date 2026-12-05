/**
 * A stage's traffic as the console reads it for its headline figures: requests
 * by status class and the latency histogram, in one read. The Apps list and an
 * app's Overview make the same read for the same window, so they share its
 * answer and show one figure.
 */
import { percentile, type SeriesQuery, type SeriesResponse } from '@ericminassian/platform-core';

export const STATUS_QUERY: SeriesQuery = { metric: 'requests', stat: 'count', groupBy: 'status' };
export const HISTOGRAM_QUERY: SeriesQuery = { metric: 'latency', stat: 'histogram' };

export interface TrafficTotals {
  readonly requests: number;
  /** Requests answered with a 5xx. */
  readonly errors: number;
  readonly p95: number | null;
}

/** The window's totals from the read's two answers (status classes, then the histogram). */
export const trafficTotals = (status: SeriesResponse, histogram: SeriesResponse): TrafficTotals => {
  const sum = (key?: string) =>
    status.series
      .filter((s) => key === undefined || s.key === key)
      .reduce((n, s) => n + s.values.reduce<number>((a, v) => a + (v ?? 0), 0), 0);
  const hist: number[] = [];
  for (const counts of histogram.histogram ?? []) counts.forEach((c, i) => (hist[i] = (hist[i] ?? 0) + c));
  return { requests: sum(), errors: sum('5xx'), p95: percentile(hist, 95) };
};
