/**
 * The filters narrowing an analytics page, as chips: each says what it keeps
 * and takes itself off; with them, how the answer was read (from the raw
 * log lines, and the share of sessions when it sampled).
 */
import type { AnalyticsDimension, AnalyticsFilters } from '@ericminassian/platform-core';
import { Database, X } from 'lucide-react';
import { countryFlag, countryName, DIMENSION_LABELS, sourceNote } from '../../lib/analytics.ts';
import { cn } from '../../lib/utils.ts';
import { Button } from '../ui/button.tsx';

const CHANNEL_LABELS: Record<string, string> = {
  direct: 'Direct',
  search: 'Search',
  social: 'Social',
  ai: 'AI assistants',
  email: 'Email',
  paid: 'Paid',
  referral: 'Referral',
};

const capitalized = (v: string) => (v ? v[0]!.toUpperCase() + v.slice(1) : v);

/** How a dimension's value reads in a row or a chip. */
export function valueLabel(dim: AnalyticsDimension, value: string): string {
  if (!value) return dim === 'referrer' ? 'No referrer' : '(none)';
  if (dim === 'channel') return CHANNEL_LABELS[value] ?? capitalized(value);
  if (dim === 'country') return countryName(value);
  if (dim === 'device') return capitalized(value);
  return value;
}

/** A value with what sets it apart at a glance: a country's flag, a path in mono. */
export function ValueText({
  dim,
  value,
  className,
}: {
  dim: AnalyticsDimension;
  value: string;
  className?: string;
}) {
  const flag = dim === 'country' ? countryFlag(value) : '';
  const mono = dim === 'page' || dim === 'entry' || dim === 'referrer';
  return (
    <span className={cn('flex min-w-0 items-center gap-2', className)}>
      {flag && (
        <span aria-hidden className="shrink-0 text-[13px] leading-none">
          {flag}
        </span>
      )}
      <span className={cn('truncate', mono && 'font-mono text-[12.5px]')}>{valueLabel(dim, value)}</span>
    </span>
  );
}

export function FilterBar({
  filters,
  onRemove,
  onClear,
  source,
  sampled,
}: {
  filters: AnalyticsFilters;
  onRemove: (dim: AnalyticsDimension) => void;
  onClear: () => void;
  source?: 'rollups' | 'insights' | undefined;
  sampled?: number | undefined;
}) {
  const note = sourceNote(source, sampled);
  if (!filters.length && !note) return null;
  return (
    <div className="flex min-h-7 flex-wrap items-center gap-2">
      {filters.length > 0 && (
        <ul aria-label="Filters" className="flex flex-wrap items-center gap-1.5">
          {filters.map((f) => (
            <li
              key={f.dim}
              className="inline-flex h-7 animate-in items-center gap-1.5 rounded-md border border-border-strong bg-background pr-1 pl-2.5 text-[13px] shadow-[0_1px_1px_rgb(0_0_0/0.03)]"
            >
              <span className="text-muted-foreground">{DIMENSION_LABELS[f.dim]}</span>
              <ValueText dim={f.dim} value={f.value} className="max-w-64 font-medium" />
              <button
                type="button"
                aria-label={`Remove filter ${DIMENSION_LABELS[f.dim]} ${valueLabel(f.dim, f.value)}`}
                onClick={() => onRemove(f.dim)}
                className="grid size-5 place-items-center rounded text-subtle outline-hidden hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-solid active:bg-active"
              >
                <X aria-hidden className="size-3.5" />
              </button>
            </li>
          ))}
          {filters.length > 1 && (
            <li>
              <Button variant="ghost" size="sm" onClick={onClear}>
                Clear filters
              </Button>
            </li>
          )}
        </ul>
      )}
      {note && (
        <span className="ml-auto inline-flex items-center gap-1.5 text-xs text-muted-foreground">
          <Database aria-hidden className="size-3.5" />
          {note}
        </span>
      )}
    </div>
  );
}
