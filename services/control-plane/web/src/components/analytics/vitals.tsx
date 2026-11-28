/**
 * How a Core Web Vital reads everywhere: its p75 in its unit with Google's
 * rating as color and word, and the split of page loads into good,
 * needs-improvement and poor as one bar.
 */
import type { Vital } from '@ericminassian/platform-core';
import { fmtPct } from '../../format.ts';
import { fmtVital, RATING_LABEL, RATING_TONE, ratingOf } from '../../lib/analytics.ts';
import { cn } from '../../lib/utils.ts';
import { StatusDot, TONE_TEXT } from '../page.tsx';

/** A vital's value with its rating's dot; the rating is its title, so color isn't the only cue. */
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
      className={cn(
        'inline-flex items-center gap-1.5 tabular',
        rating !== 'good' && TONE_TEXT[RATING_TONE[rating]],
        className,
      )}
    >
      <StatusDot tone={RATING_TONE[rating]} className="size-1.5" />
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
      <span className="sr-only">{parts.map((p) => `${fmtPct(p.share, 0)} ${p.label}`).join(', ')}</span>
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
      <div aria-hidden className="flex justify-between text-[11px] text-muted-foreground tabular">
        {parts.map((p) => (
          <span key={p.key}>{fmtPct(p.share, 0)}</span>
        ))}
      </div>
    </div>
  );
}
