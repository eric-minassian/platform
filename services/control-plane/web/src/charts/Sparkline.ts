/**
 * A trend in a table cell or a figure: a small line over a faint area, its
 * shape against its own peak, or for sparse counts (an error's events) a row
 * of columns. Plain SVG: tables hold dozens of these, and they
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
export const Sparkline = <M>(
  h: Html.H<M>,
  values: ReadonlyArray<number | null>,
  options: {
    readonly width?: number;
    readonly height?: number;
    readonly color?: string;
    /** As wide as its box: the line stretches, not its stroke. */
    readonly fluid?: boolean;
    /** Without the faint area under it. */
    readonly line?: boolean;
  } = {},
) => {
  const width = options.width ?? 88;
  const height = options.height ?? HEIGHT;
  const color = options.color ?? 'var(--chart-1)';
  const points = values.map((v) => (v === null || !Number.isFinite(v) ? null : v));
  const max = Math.max(0, ...points.filter((v): v is number => v !== null));
  const svg = h.svg.attrs({
    width: options.fluid ? '100%' : String(width),
    height: String(height),
    viewBox: `0 0 ${width} ${height}`,
    preserveAspectRatio: options.fluid ? 'none' : undefined,
    class: 'block overflow-visible',
    'aria-hidden': 'true',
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
    area === '' || options.line ? null : h.path.attrs({ d: area, fill: color, 'fill-opacity': '0.1' }),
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

const COLUMNS_WIDTH = 48;
const COLUMNS_HEIGHT = 16;
/** A column with its gap; narrower, neighbouring buckets add up into one. */
const COLUMN_PX = 2;
const COLUMN_WIDTH = 1.4;
/** The least the top stands for: a few events here and there read as few, not as peaks. */
const COLUMN_TOP = 5;

/**
 * Sparse counts (an issue's events) as columns, as a line joining 0, 0, 3, 0 would be all spikes. The
 * bucket still counting stays: for counts of trouble it's the one that matters, and `hot` says so.
 */
export const Columns = <M>(
  h: Html.H<M>,
  values: ReadonlyArray<number>,
  options: { readonly hot: boolean },
) => {
  const per = Math.max(1, Math.ceil((values.length * COLUMN_PX) / COLUMNS_WIDTH));
  const sums = Array.from({ length: Math.ceil(values.length / per) }, (_, i) =>
    values.slice(i * per, (i + 1) * per).reduce((n, v) => n + v, 0),
  );
  const max = Math.max(COLUMN_TOP, ...sums);
  const slot = COLUMNS_WIDTH / Math.max(sums.length, 1);
  return h.svg
    .attrs({
      width: String(COLUMNS_WIDTH),
      height: String(COLUMNS_HEIGHT),
      viewBox: `0 0 ${COLUMNS_WIDTH} ${COLUMNS_HEIGHT}`,
      class: 'block shrink-0',
      'aria-hidden': 'true',
    })
    .children(
      sums.map((v, i) => {
        // Any count at all stands 2px tall, and none is a tick: one event in a quiet day still shows.
        const tall = Math.max(v > 0 ? 2 : 0.75, (v / max) * COLUMNS_HEIGHT);
        return h.rect.key(String(i)).attrs({
          x: (i * slot).toFixed(2),
          y: (COLUMNS_HEIGHT - tall).toFixed(2),
          width: String(COLUMN_WIDTH),
          height: tall.toFixed(2),
          fill: options.hot && i === sums.length - 1 ? 'var(--bad-edge)' : 'var(--data)',
        });
      }),
    );
};
