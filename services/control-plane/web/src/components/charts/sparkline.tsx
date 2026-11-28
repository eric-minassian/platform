/**
 * A trend in a table cell or a figure: a small line over a faint area, its
 * shape against its own peak. Plain SVG: tables can hold dozens of these,
 * and they need no axes, focus or tooltip. No dot on the last value: the
 * newest bucket is usually still filling, and a dot would make its dip
 * look like the news.
 */

/**
 * The buckets of a trend that are over: those still counting (a relative
 * window's last, a few minutes in) are left off, or every count's trend
 * would end in a dip that isn't one. `starts` are the buckets' starts, epoch ms.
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

/**
 * About how many buckets a sparkline asks for: a trend, not every bucket
 * (a day is hours), so a count's jitter doesn't turn into a barcode.
 */
export const SPARKLINE_POINTS = 32;

/** A sparkline's height everywhere, so a column of them lines up. */
const HEIGHT = 20;
const STROKE = 1.5;

export function Sparkline({
  values,
  width = 88,
  height = HEIGHT,
  color = 'var(--chart-1)',
  label,
}: {
  values: ReadonlyArray<number | null>;
  width?: number;
  height?: number;
  color?: string;
  /** What it shows, for screen readers; omitted when the figure beside it says it. */
  label?: string;
}) {
  const points = values.map((v) => (v === null || !Number.isFinite(v) ? null : v));
  const max = Math.max(0, ...points.filter((v): v is number => v !== null));
  if (points.length < 2) return <svg width={width} height={height} aria-hidden />;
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
  return (
    <svg
      width={width}
      height={height}
      viewBox={`0 0 ${width} ${height}`}
      className="block overflow-visible"
      role={label ? 'img' : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
    >
      {area && <path d={area} fill={color} fillOpacity={0.1} />}
      <path
        d={line}
        fill="none"
        stroke={color}
        strokeWidth={STROKE}
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
    </svg>
  );
}
