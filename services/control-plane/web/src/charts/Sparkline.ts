/**
 * A trend in a table cell or a figure: a small line over a faint area, its
 * shape against its own peak. Plain SVG: tables hold dozens of these, and they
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
    readonly label?: string;
  } = {},
) => {
  const width = options.width ?? 88;
  const height = options.height ?? HEIGHT;
  const color = options.color ?? 'var(--chart-1)';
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
  let line = '';
  let pen = false;
  points.forEach((v, i) => {
    if (v === null) {
      pen = false;
      return;
    }
    line += `${pen ? 'L' : 'M'}${(i * step).toFixed(2)} ${y(v).toFixed(2)}`;
    pen = true;
  });
  const lastIndex = points.findLastIndex((v) => v !== null);
  const firstIndex = points.findIndex((v) => v !== null);
  const area =
    firstIndex >= 0 && lastIndex > firstIndex
      ? `${line}L${(lastIndex * step).toFixed(2)} ${height}L${(firstIndex * step).toFixed(2)} ${height}Z`
      : '';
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
