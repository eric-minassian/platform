/** A part's calls over time, as a chart draws them. */
import { QUERY_RESOLUTION_MS, type QueryResolution, type UsesResponse } from '@ericminassian/platform-core';

/** How long an answer counted calls for: its range, or since the stage began to where that's later. */
export const countedMinutes = (read: Pick<UsesResponse, 'from' | 'to' | 'sdk'>): number =>
  Math.max(
    0,
    Date.parse(read.to) - Math.max(Date.parse(read.from), Date.parse(read.sdk.since ?? read.from)),
  ) / 60_000;

/**
 * The buckets a chart of an answer's calls has, all of them (one without any calls isn't in the answer),
 * in steps of `least` when the answer's own are finer.
 */
export const callBuckets = (
  read: Pick<UsesResponse, 'from' | 'to' | 'res'>,
  least: QueryResolution = read.res,
): {
  readonly res: QueryResolution;
  readonly timestamps: ReadonlyArray<number>;
  /** A figure of each bucket. */
  readonly values: <A extends { readonly time: string }>(
    rows: ReadonlyArray<A>,
    of: (row: A) => number,
  ) => ReadonlyArray<number>;
} => {
  const res = QUERY_RESOLUTION_MS[least] > QUERY_RESOLUTION_MS[read.res] ? least : read.res;
  const step = QUERY_RESOLUTION_MS[res];
  const start = Math.floor(Date.parse(read.from) / step) * step;
  const count = Math.max(1, Math.ceil((Date.parse(read.to) - start) / step));
  return {
    res,
    timestamps: Array.from({ length: count }, (_, i) => start + i * step),
    values: (rows, of) => {
      const sums = Array.from({ length: count }, () => 0);
      for (const row of rows) {
        const i = Math.floor((Date.parse(row.time) - start) / step);
        if (sums[i] !== undefined) sums[i] += of(row);
      }
      return sums;
    },
  };
};
