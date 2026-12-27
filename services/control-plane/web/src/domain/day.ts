/**
 * A stage's last 24 hours as its Overview draws them: requests, 5xx, p95 and how long answers took,
 * by half hour, and the day they're compared with.
 */
import {
  bucketPercentile,
  QUERY_RESOLUTION_MS,
  type QueryResolution,
  type SeriesResponse,
  type UptimePoint,
} from '@ericminassian/platform-core';
import type { TimeSearch } from './time.ts';

export const DAY: TimeSearch = { range: '24h' };
export const DAY_MS = 86_400_000;
export const DAY_RES: QueryResolution = '30m';
const STEP = QUERY_RESOLUTION_MS[DAY_RES];

type Values = ReadonlyArray<number | null>;

export interface DaySeries {
  /** The half hours' starts, epoch ms. */
  readonly timestamps: ReadonlyArray<number>;
  readonly stepMs: number;
  readonly requests: ReadonlyArray<number>;
  /** Of those, answered without a 5xx, and with one. */
  readonly answered: ReadonlyArray<number>;
  readonly failed: ReadonlyArray<number>;
  /** The share with a 5xx; null in a half hour without requests. */
  readonly rate: Values;
  readonly p95: Values;
  /** The typical request's time. */
  readonly p50: Values;
}

/** The day from its two answers: requests by status class, and the latency histogram. */
export const daySeries = (status: SeriesResponse, histogram: SeriesResponse): DaySeries => {
  const requests = status.timestamps.map((_, i) =>
    status.series.reduce((n, series) => n + (series.values[i] ?? 0), 0),
  );
  const errors = status.series.find((series) => series.key === '5xx')?.values ?? [];
  const failed = requests.map((_, i) => errors[i] ?? 0);
  const at = (p: number) =>
    status.timestamps.map((_, i) => bucketPercentile(histogram.histogram?.[i] ?? [], p));
  return {
    timestamps: status.timestamps.map((t) => Date.parse(t)),
    stepMs: QUERY_RESOLUTION_MS[status.res],
    requests,
    answered: requests.map((n, i) => n - failed[i]!),
    failed,
    rate: requests.map((n, i) => (n === 0 ? null : (failed[i]! / n) * 100)),
    p95: at(95),
    p50: at(50),
  };
};

/**
 * The 24 hours before the ones ending `now`. Pinned to the start of the current half hour, so the
 * read it's asked with changes once a half hour, not on every refresh.
 */
export const dayBefore = (now: number): TimeSearch => {
  const to = Math.floor(now / STEP) * STEP - DAY_MS;
  return { from: to - DAY_MS, to };
};

/**
 * What the day can be told against: the day before, or for a stage made during it only when it was
 * made. A stage from the day before has half a day there, which would compare as a rise.
 */
export const comparisonOf = (createdAt: string, now: number): 'day' | 'created' | undefined => {
  const age = now - Date.parse(createdAt);
  return age <= DAY_MS ? 'created' : age >= 2 * DAY_MS ? 'day' : undefined;
};

/**
 * How long the stage took to answer, by half hour: its checks' typical time, or its visitors' where
 * their requests stood in for checks (the pinger asks only a stage that's quiet).
 */
export const answerTimes = (points: ReadonlyArray<UptimePoint>, day: DaySeries): Values =>
  day.timestamps.map((from, i) => {
    const times = points.flatMap((point) => {
      const at = Date.parse(point.ts);
      return point.source === 'check' && point.ok && at >= from && at < from + day.stepMs ? [point.ms] : [];
    });
    if (times.length === 0) return day.p50[i] ?? null;
    return times.toSorted((a, b) => a - b)[Math.floor(times.length / 2)]!;
  });
