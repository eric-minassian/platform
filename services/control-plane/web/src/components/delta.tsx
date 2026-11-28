/**
 * A figure's change from the previous period. Colored only when it's both a
 * direction that matters and big enough to (3% and up): a −0.9% isn't news.
 */
import { fmtPct } from '../format.ts';
import { cn } from '../lib/utils.ts';

export function Delta({
  now,
  before,
  better,
  points = false,
}: {
  now: number | null;
  before: number | null;
  better: 'up' | 'down' | 'none';
  /**
   * The figures are shares (0–1): the change reads in percentage points ("+0.2 pts"), since "+12%"
   * of a rate is ambiguous. Whether it's news is still judged relative to the earlier share.
   */
  points?: boolean;
}) {
  if (now === null || before === null || (before === 0 && !points)) return <span>no earlier data</span>;
  const change = before === 0 ? (now === 0 ? 0 : Infinity) : (now - before) / before;
  const pts = (now - before) * 100;
  if (points ? Math.abs(pts) < 0.05 : Math.abs(change) < 0.005) {
    return <span className="whitespace-nowrap">no change</span>;
  }
  const good = better === 'none' || Math.abs(change) < 0.03 ? undefined : change > 0 === (better === 'up');
  const size = points
    ? `${Math.abs(pts) < 10 ? Math.abs(pts).toFixed(1) : Math.abs(pts).toFixed(0)} pts`
    : fmtPct(Math.abs(change));
  return (
    // One line in a narrow figure cell; it may wrap between the change and its phrase, not inside either.
    <span>
      <span
        className={cn('whitespace-nowrap', good === undefined ? undefined : good ? 'text-ok' : 'text-bad')}
      >
        {(points ? pts : change) > 0 ? '+' : '−'}
        {size}
      </span>{' '}
      <span className="whitespace-nowrap">vs previous</span>
    </span>
  );
}
