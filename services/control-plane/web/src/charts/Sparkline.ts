/**
 * A trend in a table cell or a figure: a small line over a faint area, its
 * shape against its own peak, or for sparse counts (an error's events) a row
 * of columns on a baseline. Plain SVG: tables hold dozens of these, and they
 * need no axes, focus or tooltip. No dot on the last value: the newest bucket
 * is usually still filling, and a dot would make its dip look like the news.
 */
import type { Html } from 'effect/ui/html';

/**
 * The buckets of a trend that are over: those still counting (a moving window's last, a few
 * minutes in) are left off, or every count's trend would end in a dip that isn't one.
 */
export function settled<T>(
  values: readonly T[],
  starts: readonly number[],
  stepMs: number,
  now: number,
): readonly T[] {
  let n = values.length;
  while (n > 0 && (starts[n - 1] ?? 0) + stepMs > now) n--;
  return n === values.length ? values : values.slice(0, n);
}

/** About how many buckets a sparkline asks for: a trend, not every bucket. */
export const SPARKLINE_POINTS = 32;

const HEIGHT = 20;
const STROKE = 1.5;
/** Columns at least this wide with their gap: narrower, neighbouring buckets add up into one. */
const COLUMN_PX = 3;
/** The least a column chart's top stands for: a few events here and there read as few, not as peaks. */
const COLUMN_TOP = 4;

/** Counts summed into columns at least `COLUMN_PX` wide with their gap, in a box `width` wide. */
const columnSums = (values: ReadonlyArray<number | null>, width: number): number[] => {
  const per = Math.max(1, Math.ceil((values.length * COLUMN_PX) / width));
  const sums: number[] = [];
  for (let i = 0; i < values.length; i += per) {
    sums.push(
      values.slice(i, i + per).reduce<number>((n, v) => n + (v !== null && Number.isFinite(v) ? v : 0), 0),
    );
  }
  return sums;
};

/**
 * The tallest column of these counts' sparklines at `width`: a list's rows pass the largest of
 * theirs as `top`, so their columns share a scale and one event is as tall in every row.
 */
export const columnPeak = (rows: ReadonlyArray<ReadonlyArray<number | null>>, width: number): number =>
  Math.max(0, ...rows.flatMap((values) => columnSums(values, width)));

export const Sparkline = <M>(
  h: Html.H<M>,
  values: ReadonlyArray<number | null>,
  options: {
    readonly width?: number;
    readonly height?: number;
    readonly color?: string;
    readonly label?: string;
    /**
     * Counts as columns: a line joining sparse counts (0, 0, 3, 0) is all spikes. The bucket still
     * counting stays: for counts of trouble it's the one that matters.
     */
    readonly columns?: boolean;
    /** Columns: what the box's top stands for, shared by a list's rows (`columnPeak`); else the row's own peak. */
    readonly top?: number;
  } = {},
) => {
  const width = options.width ?? 88;
  const height = options.height ?? HEIGHT;
  const color = options.color ?? 'var(--chart-1)';
  if (options.columns === true)
    return columns(h, values, { width, height, color, label: options.label, top: options.top });
  const points = values.map((v) => (v === null || !Number.isFinite(v) ? null : v));
  const max = Math.max(0, ...points.filter((v): v is number => v !== null));
  const svg = h.svg.attrs({
    width: String(width),
    height: String(height),
    viewBox: `0 0 ${width} ${height}`,
    class: 'block overflow-visible',
    role: options.label === undefined ? undefined : 'img',
    'aria-label': options.label,
    'aria-hidden': options.label === undefined ? 'true' : undefined,
  });
  if (points.length < 2) return svg;
  const step = width / (points.length - 1);
  // Half the stroke stays inside the box at the top and bottom, so a peak or a flat zero isn't clipped.
  const pad = STROKE / 2;
  const y = (v: number) => height - pad - (max > 0 ? ((height - 2 * pad) * v) / max : 0);
  // The runs of values between gaps: each is its own stretch of line, and of area down to the
  // baseline, so a gap stays empty rather than bridged. A value alone between gaps is a dot.
  const runs: Array<Array<readonly [x: string, y: string]>> = [];
  let run: Array<readonly [x: string, y: string]> | undefined;
  points.forEach((v, i) => {
    if (v === null) {
      run = undefined;
      return;
    }
    if (run === undefined) runs.push((run = []));
    run.push([(i * step).toFixed(2), y(v).toFixed(2)]);
  });
  const trace = (r: ReadonlyArray<readonly [x: string, y: string]>) =>
    r.map(([x, v], i) => `${i === 0 ? 'M' : 'L'}${x} ${v}`).join('');
  const line = runs.map((r) => (r.length === 1 ? `${trace(r)}h0` : trace(r))).join('');
  const area = runs
    .filter((r) => r.length > 1)
    .map((r) => `${trace(r)}L${r.at(-1)![0]} ${height}L${r[0]![0]} ${height}Z`)
    .join('');
  return svg.children(
    area === '' ? null : h.path.attrs({ d: area, fill: color, 'fill-opacity': '0.1' }),
    line === ''
      ? null
      : h.path.attrs({
          d: line,
          fill: 'none',
          stroke: color,
          'stroke-width': String(STROKE),
          'stroke-linejoin': 'round',
          'stroke-linecap': 'round',
          'vector-effect': 'non-scaling-stroke',
        }),
  );
};

/**
 * Counts as columns on a hairline baseline, buckets too narrow for a column summed with their
 * neighbours. Heights go by the square root: a burst stays the tallest, and a trickle of ones and
 * threes beside it still reads as ones and threes, not one flat row at the least height.
 */
const columns = <M>(
  h: Html.H<M>,
  values: ReadonlyArray<number | null>,
  options: {
    readonly width: number;
    readonly height: number;
    readonly color: string;
    readonly label?: string | undefined;
    readonly top?: number | undefined;
  },
) => {
  const { width, height, color } = options;
  const sums = columnSums(values, width);
  const max = Math.max(COLUMN_TOP, options.top ?? 0, ...sums);
  const slot = width / Math.max(sums.length, 1);
  const bar = Math.max(1, slot - 1);
  return h.svg
    .attrs({
      width: String(width),
      height: String(height),
      viewBox: `0 0 ${width} ${height}`,
      class: 'block',
      role: options.label === undefined ? undefined : 'img',
      'aria-label': options.label,
      'aria-hidden': options.label === undefined ? 'true' : undefined,
    })
    .children(
      h.rect.attrs({
        x: '0',
        y: String(height - 1),
        width: String(width),
        height: '1',
        fill: 'var(--divider)',
      }),
      sums.map((v, i) => {
        if (v <= 0) return null;
        // Any count at all stands 2px over the baseline: one event in a quiet range still shows.
        const tall = Math.max(3, Math.sqrt(v / max) * height);
        return h.rect.key(String(i)).attrs({
          x: (i * slot).toFixed(2),
          y: (height - tall).toFixed(2),
          width: bar.toFixed(2),
          height: tall.toFixed(2),
          rx: '0.5',
          fill: color,
        });
      }),
    );
};
