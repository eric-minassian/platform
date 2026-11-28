/**
 * How a Core Web Vital reads everywhere: its p75 in its unit, flagged by a dot
 * when Google rates it below good, and the split of page loads into good,
 * needs-improvement and poor as one bar.
 */
import type { Vital } from '@ericminassian/platform-core';
import { fmtPct } from '../../format.ts';
import { fmtVital, RATING_LABEL, RATING_TONE, ratingOf } from '../../lib/analytics.ts';
import { cn } from '../../lib/utils.ts';
import { StatusDot } from '../page.tsx';

/**
 * A vital's value, in the text color: a rating below good adds a dot of its
 * tone (as `Flagged` does for any number past its threshold), and the rating
 * is its title.
 */
export function VitalValue({
  vital,
  value,
  className,
}: {
  vital: Vital;
  value: number | null | undefined;
  className?: string;
}) {
  const rating = ratingOf(vital, value);
  if (!rating) return <span className={cn('text-subtle', className)}>—</span>;
  return (
    <span
      title={RATING_LABEL[rating]}
      // One line box tall and top-aligned: a dot first in an inline flex box would set its baseline,
      // and a flagged row would stand 2px taller than its neighbours.
      className={cn('inline-flex h-5 items-center gap-1.5 align-top whitespace-nowrap tabular', className)}
    >
      {rating !== 'good' && (
        <StatusDot tone={RATING_TONE[rating]} label={RATING_LABEL[rating]} className="size-1.5" />
      )}
      {fmtVital(vital, value)}
    </span>
  );
}

/** Good, needs-improvement and poor shares (0–1) of page loads, side by side. */
export function ShareBar({
  good,
  needsImprovement,
  poor,
  className,
}: {
  good: number;
  needsImprovement: number;
  poor: number;
  className?: string;
}) {
  const parts = [
    { key: 'good', share: good, color: 'bg-ok-mark', label: 'good' },
    { key: 'ni', share: needsImprovement, color: 'bg-warn-mark', label: 'need improvement' },
    { key: 'poor', share: poor, color: 'bg-bad-mark', label: 'poor' },
  ];
  return (
    <div className={cn('flex flex-col gap-1.5', className)}>
      <span className="sr-only">{parts.map((p) => `${fmtPct(p.share)} ${p.label}`).join(', ')}</span>
      <div aria-hidden className="flex h-1.5 w-full gap-px overflow-hidden rounded-full bg-accent">
        {parts.map(
          (p) =>
            p.share > 0 && (
              <span
                key={p.key}
                className={cn(
                  'h-full transition-[width] duration-300 motion-reduce:transition-none',
                  p.color,
                )}
                style={{ width: `${p.share * 100}%` }}
              />
            ),
        )}
      </div>
      {/* Each share beside its color, so the three read without the bar's widths to go on. */}
      <div aria-hidden className="flex justify-between gap-2 text-xs text-muted-foreground tabular">
        {parts.map((p) => (
          <span key={p.key} className="inline-flex items-center gap-1 whitespace-nowrap">
            <span className={cn('size-1.5 rounded-full', p.color)} />
            {fmtPct(p.share)}
          </span>
        ))}
      </div>
    </div>
  );
}
