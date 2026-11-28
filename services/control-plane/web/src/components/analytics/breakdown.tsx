/**
 * Breakdown cards (after Vercel's Web Analytics): each value of a dimension a
 * row with a bar of its share, or, for a dimension of a few values (devices),
 * one bar split between them. Clicking a value filters the whole page by it
 * (clicking it again takes the filter off).
 */
import { useAtomValue } from '@effect/atom-react';
import type {
  AnalyticsDimension,
  AnalyticsFilters,
  BreakdownResponse,
  BreakdownRow,
} from '@ericminassian/platform-core';
import { AsyncResult } from 'effect/reactivity';
import { type CSSProperties, type ReactNode, useEffect, useState } from 'react';
import { breakdownAtom } from '../../data/analytics.ts';
import { fmtNum, fmtPct } from '../../format.ts';
import { DIMENSION_LABELS } from '../../lib/analytics.ts';
import { isStandIn, useAutoRefresh, useSticky } from '../../lib/hooks.ts';
import { CATEGORICAL } from '../../lib/series.ts';
import type { TimeSearch } from '../../lib/time.ts';
import { cn } from '../../lib/utils.ts';
import { heldFade } from '../charts/chart-group.tsx';
import { EmptyState, LoadError, ScrollFade } from '../page.tsx';
import { Button } from '../ui/button.tsx';
import { Segmented } from '../ui/segmented.tsx';
import { Skeleton } from '../ui/skeleton.tsx';
import { ValueText, valueLabel } from './filters.tsx';

/** Rows a card shows before "Show all". */
const SHOWN = 8;

type Count = 'views' | 'visitors' | 'sessions';

const COUNT_LABEL: Record<Count, string> = { views: 'Views', visitors: 'Visitors', sessions: 'Sessions' };

/** Which count a dimension's rows lead with: views for pages, sessions for entries, visitors otherwise. */
const PREFERRED: Record<'page' | 'entry' | 'other', readonly Count[]> = {
  page: ['views', 'visitors', 'sessions'],
  entry: ['sessions', 'visitors', 'views'],
  other: ['visitors', 'sessions', 'views'],
};

function countOf(by: AnalyticsDimension, rows: readonly BreakdownRow[]): Count {
  const order = PREFERRED[by === 'page' || by === 'entry' ? by : 'other'];
  return order.find((c) => rows.some((r) => r[c] !== undefined)) ?? order[0]!;
}

export interface BreakdownTab<T extends string> {
  readonly value: T;
  readonly label: string;
}

interface Scope {
  readonly app: string;
  readonly stage: string;
  readonly time: TimeSearch;
  readonly filters: AnalyticsFilters;
  readonly onFilter: (dim: AnalyticsDimension, value: string) => void;
}

/** A dimension's rows, kept on screen (dimmed) while another range, filter or tab is read. */
function useBreakdown({ app, stage, time, filters }: Scope, by: AnalyticsDimension) {
  const atom = breakdownAtom({ app, stage, time, by, f: filters });
  useAutoRefresh(atom, time.from === undefined);
  return useSticky(useAtomValue(atom));
}

/** A card's frame: its title (and what picks within it) over its body, as a `Panel` draws them. */
function Card({
  label,
  title,
  actions,
  children,
  className,
}: {
  /** The card's accessible name. */
  label: string;
  title: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return (
    <section aria-label={label} className={cn('flex min-w-0 flex-col rounded-xl border bg-card', className)}>
      <header className="flex min-h-12 flex-wrap items-center gap-x-3 gap-y-2 px-5 pt-4 pb-2">
        <h2 className="min-w-0 flex-1 truncate text-[15px] font-semibold tracking-tight">{title}</h2>
        {actions && <div className="-my-1 flex items-center gap-1.5">{actions}</div>}
      </header>
      {children}
    </section>
  );
}

/**
 * How many rows each dimension showed last, so a card read again (another
 * visit, another app's same card) holds the height its rows will take.
 */
const lastRows = new Map<string, number>();

export function BreakdownCard<T extends string>({
  title,
  tabs,
  tab,
  onTab,
  by,
  shown = SHOWN,
  actions,
  className,
  ...scope
}: Scope & {
  /** The card's name; its title too when it has one tab. */
  title: string;
  tabs: readonly BreakdownTab<T>[];
  tab: T;
  onTab: (tab: T) => void;
  /** The dimension the rows are of (a tab can cover several, chosen in `actions`). */
  by: AnalyticsDimension;
  /** Rows shown before "Show all". */
  shown?: number;
  /** Before the tabs, e.g. a choice within the tab. */
  actions?: ReactNode;
  className?: string;
}) {
  const result = useBreakdown(scope, by);
  // Rows held over from another tab name their own dimension until the tab's arrive.
  const shownBy = AsyncResult.isSuccess(result) ? result.value.by : by;
  const active = scope.filters.find((f) => f.dim === shownBy)?.value;
  const memo = `${scope.app}|${by}`;
  return (
    <Card
      label={title}
      title={tabs.length > 1 ? (tabs.find((t) => t.value === tab)?.label ?? title) : title}
      className={className}
      actions={
        (actions || tabs.length > 1) && (
          <>
            {actions}
            {tabs.length > 1 && <Segmented<T> label={title} value={tab} onChange={onTab} options={tabs} />}
          </>
        )
      }
    >
      {AsyncResult.isSuccess(result) ? (
        // Another range or filter keeps the last rows, dimmed, until its own arrive.
        <Rows
          key={shownBy}
          response={result.value}
          by={shownBy}
          shown={shown}
          active={active}
          held={isStandIn(result)}
          onFilter={scope.onFilter}
          memo={memo}
        />
      ) : result._tag === 'Failure' ? (
        <div className="flex flex-1 flex-col justify-center">
          <LoadError error={result.cause} />
        </div>
      ) : (
        <RowsSkeleton
          rows={Math.min(lastRows.get(memo) ?? shown, shown)}
          more={(lastRows.get(memo) ?? shown + 1) > shown}
        />
      )}
    </Card>
  );
}

/** A row's height (`h-8`). */
const ROW_PX = 32;

/** The column header's line, then the rows (and the "Show all" line) as they will sit. */
function RowsSkeleton({ rows, more }: { rows: number; more: boolean }) {
  return (
    <div aria-busy className="flex flex-1 flex-col pb-1">
      <div className="flex h-9 items-end px-5 pb-1.5">
        <Skeleton className="h-3 w-20" />
      </div>
      <div className="flex flex-col px-3">
        {Array.from({ length: rows }, (_, i) => (
          <div key={i} className="flex items-center px-2" style={{ height: ROW_PX }}>
            <Skeleton className="h-6" style={{ width: `${92 - i * 9}%` }} />
          </div>
        ))}
      </div>
      {more && <div className="mt-auto h-[37px] border-t" />}
    </div>
  );
}

function Rows({
  response,
  by,
  shown,
  active,
  held,
  onFilter,
  memo,
}: {
  response: BreakdownResponse;
  by: AnalyticsDimension;
  shown: number;
  active: string | undefined;
  held: boolean;
  onFilter: (dim: AnalyticsDimension, value: string) => void;
  /** Where its row count is kept for the next read's skeleton (`lastRows`). */
  memo: string;
}) {
  const [all, setAll] = useState(false);
  const rows = response.rows;
  useEffect(() => {
    if (!held) lastRows.set(memo, rows.length);
  }, [held, rows.length, memo]);
  const count = countOf(by, rows);
  // Bounces exist only where the take-back line names the dimension; elsewhere the column is left out.
  const bounces = rows.some((r) => r.bounces !== undefined && r.sessions !== undefined);
  const max = Math.max(1, ...rows.map((r) => r[count] ?? 0));
  if (rows.length === 0)
    return <EmptyState title="Nothing in this range" className="flex-1 justify-center py-8" />;
  return (
    <div
      aria-busy={held || undefined}
      className={cn('flex flex-1 flex-col pb-1', heldFade(held))}
      style={{ '--rows-room': `${shown * ROW_PX}px` } as CSSProperties}
    >
      <div
        aria-hidden
        className="grid h-9 shrink-0 grid-cols-[minmax(0,1fr)_4.5rem] items-end gap-x-3 px-5 pb-1.5 text-xs font-medium text-muted-foreground data-[bounces]:grid-cols-[minmax(0,1fr)_4.5rem_4.5rem]"
        data-bounces={bounces || undefined}
      >
        <span>{DIMENSION_LABELS[by]}</span>
        <span className="text-right">{COUNT_LABEL[count]}</span>
        {bounces && <span className="text-right">Bounce</span>}
      </div>
      {/* All of them scroll in the room of the first `shown`: the card keeps its height, and its neighbour's. */}
      <ScrollFade className="max-h-(--rows-room) shrink-0">
        <ul
          aria-label={`${DIMENSION_LABELS[by]} by ${COUNT_LABEL[count].toLowerCase()}`}
          className="flex flex-col px-3"
        >
          {(all ? rows : rows.slice(0, shown)).map((r) => {
            const n = r[count] ?? 0;
            const on = active === r.value;
            const rate = r.bounces !== undefined && r.sessions ? r.bounces / r.sessions : undefined;
            return (
              <li key={r.value}>
                <button
                  type="button"
                  aria-pressed={on}
                  title={on ? 'Remove this filter' : `Show only ${valueLabel(by, r.value)}`}
                  onClick={() => onFilter(by, r.value)}
                  data-bounces={bounces || undefined}
                  className={cn(
                    'relative grid h-8 w-full cursor-default grid-cols-[minmax(0,1fr)_4.5rem] items-center gap-x-3 rounded-md px-2 text-left text-[13px] outline-hidden hover:bg-muted focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring focus-visible:outline-solid active:bg-accent data-[bounces]:grid-cols-[minmax(0,1fr)_4.5rem_4.5rem]',
                    // The filter's row: its bar darker and a rule at its start, as a selected row has.
                    on &&
                      'before:absolute before:inset-y-1 before:left-0 before:z-10 before:w-0.5 before:rounded-full before:bg-foreground',
                  )}
                >
                  <span
                    aria-hidden
                    className={cn(
                      'pointer-events-none absolute inset-y-1 left-0 rounded-[5px] transition-[width,background-color] duration-300 motion-reduce:transition-none',
                      on ? 'bg-info-mark/25' : 'bg-info-mark/10',
                    )}
                    style={{ width: `${Math.max(1.5, (n / max) * 100)}%` }}
                  />
                  <ValueText dim={by} value={r.value} className={cn('relative', on && 'font-medium')} />
                  <span className="relative text-right tabular">{fmtNum(n)}</span>
                  {bounces && (
                    <span className="relative text-right text-muted-foreground tabular">
                      {rate === undefined ? '—' : fmtPct(rate, 0)}
                    </span>
                  )}
                </button>
              </li>
            );
          })}
        </ul>
      </ScrollFade>
      {rows.length > shown && (
        <div className="mt-auto border-t px-3 py-1.5 max-sm:mt-2">
          <Button variant="ghost" size="xs" onClick={() => setAll(!all)} aria-expanded={all}>
            {all ? `Top ${shown}` : `Show all ${rows.length}`}
          </Button>
        </div>
      )}
    </div>
  );
}

/** Devices the platform tells apart, in the order their colors follow (a color stays with its device). */
const DEVICES = ['desktop', 'mobile', 'tablet'];

const deviceColor = (value: string): string => {
  const i = DEVICES.indexOf(value);
  return i >= 0 ? CATEGORICAL[i]! : 'var(--chart-neutral)';
};

/**
 * Devices: a handful of values, so one bar split between them, each a share
 * of visitors with its color, rather than a list mostly left empty.
 */
export function DeviceSplit({ className, ...scope }: Scope & { className?: string }) {
  const result = useBreakdown(scope, 'device');
  const active = scope.filters.find((f) => f.dim === 'device')?.value;
  return (
    <Card label="Devices" title="Devices" className={className}>
      <div className="flex min-h-[68px] flex-col justify-center px-5 pt-1 pb-4">
        {AsyncResult.isSuccess(result) ? (
          <Split
            response={result.value}
            active={active}
            held={isStandIn(result)}
            onFilter={(value) => scope.onFilter('device', value)}
          />
        ) : result._tag === 'Failure' ? (
          <LoadError error={result.cause} className="py-2" />
        ) : (
          <div aria-busy className="flex flex-col">
            <Skeleton className="h-2 w-full rounded-full" />
            <div className="mt-3 flex h-7 items-center gap-4 px-2">
              {[80, 72, 64].map((w) => (
                <Skeleton key={w} className="h-3" style={{ width: w }} />
              ))}
            </div>
          </div>
        )}
      </div>
    </Card>
  );
}

function Split({
  response,
  active,
  held,
  onFilter,
}: {
  response: BreakdownResponse;
  active: string | undefined;
  held: boolean;
  onFilter: (value: string) => void;
}) {
  const count = countOf('device', response.rows);
  const rows = response.rows.filter((r) => (r[count] ?? 0) > 0);
  const total = rows.reduce((n, r) => n + (r[count] ?? 0), 0);
  if (total === 0) return <p className="text-center text-sm text-muted-foreground">Nothing in this range</p>;
  return (
    <div aria-busy={held || undefined} className={cn('flex flex-col', heldFade(held))}>
      {/* The legend under it says the same in words; a 2px gap keeps neighbours apart. */}
      <div aria-hidden className="flex h-2 gap-0.5 overflow-hidden rounded-full">
        {rows.map((r) => (
          <span
            key={r.value}
            className={cn(
              'h-full min-w-0.5 transition-[width,opacity] duration-300 motion-reduce:transition-none',
              active !== undefined && active !== r.value && 'opacity-30',
            )}
            style={{ width: `${((r[count] ?? 0) / total) * 100}%`, background: deviceColor(r.value) }}
          />
        ))}
      </div>
      <ul
        aria-label={`Device by ${COUNT_LABEL[count].toLowerCase()}`}
        className="mt-3 -ml-2 flex flex-wrap gap-1"
      >
        {rows.map((r) => {
          const n = r[count] ?? 0;
          const on = active === r.value;
          const label = valueLabel('device', r.value);
          const rate = r.bounces !== undefined && r.sessions ? r.bounces / r.sessions : undefined;
          return (
            <li key={r.value}>
              <button
                type="button"
                aria-pressed={on}
                aria-label={`${label}: ${fmtPct(n / total)}, ${fmtNum(n)} ${COUNT_LABEL[count].toLowerCase()}`}
                title={`${fmtNum(n)} ${COUNT_LABEL[count].toLowerCase()}${rate === undefined ? '' : ` · ${fmtPct(rate, 0)} bounce`} · ${on ? 'Remove this filter' : `Show only ${label}`}`}
                onClick={() => onFilter(r.value)}
                className={cn(
                  'inline-flex h-7 cursor-default items-center gap-2 rounded-md px-2 text-[13px] whitespace-nowrap outline-hidden hover:bg-muted focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring focus-visible:outline-solid active:bg-accent',
                  on && 'bg-accent font-medium shadow-[inset_0_0_0_1px_var(--border-strong)] hover:bg-accent',
                )}
              >
                <span
                  aria-hidden
                  className="size-2 rounded-[2px]"
                  style={{ background: deviceColor(r.value) }}
                />
                {label}
                <span className="text-muted-foreground tabular">{fmtPct(n / total)}</span>
              </button>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
