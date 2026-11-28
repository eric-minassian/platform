/** A figure's change from the previous period, colored when the direction is good or bad. */
import { fmtPct } from '../format.ts';

export function Delta({
  now,
  before,
  better,
}: {
  now: number | null;
  before: number | null;
  better: 'up' | 'down' | 'none';
}) {
  if (now === null || before === null || before === 0) return <span>no earlier data</span>;
  const change = (now - before) / before;
  if (Math.abs(change) < 0.005) return <span>same as the previous period</span>;
  const good = better === 'none' ? undefined : change > 0 === (better === 'up');
  return (
    <span>
      <span className={good === undefined ? undefined : good ? 'text-ok' : 'text-bad'}>
        {change > 0 ? '+' : '−'}
        {fmtPct(Math.abs(change), Math.abs(change) < 0.1 ? 1 : 0)}
      </span>{' '}
      vs previous period
    </span>
  );
}
