/**
 * A breakdown card (after Vercel's Web Analytics): tabs for the dimensions it
 * covers, each value a row with a bar of its share, and clicking a row
 * filters the whole page by it (clicking it again takes the filter off).
 */
import { useAtomValue } from '@effect/atom-react';
import type {
  AnalyticsDimension,
  AnalyticsFilters,
  BreakdownResponse,
  BreakdownRow,
} from '@ericminassian/platform-core';
import { AsyncResult } from 'effect/reactivity';
import { type ReactNode, useState } from 'react';
import { breakdownAtom } from '../../data/analytics.ts';
import { fmtNum, fmtPct } from '../../format.ts';
import { DIMENSION_LABELS } from '../../lib/analytics.ts';
import { useAutoRefresh, useSticky } from '../../lib/hooks.ts';
import type { TimeSearch } from '../../lib/time.ts';
import { cn } from '../../lib/utils.ts';
import { EmptyState, ErrorNotice } from '../page.tsx';
import { Button } from '../ui/button.tsx';
import { Skeleton } from '../ui/skeleton.tsx';
import { Tabs, TabsList, TabsTab } from '../ui/tabs.tsx';
import { ValueText, valueLabel } from './filters.tsx';

/** Rows shown before "Show all". */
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

export function BreakdownCard<T extends string>({
  title,
  tabs,
  tab,
  onTab,
  by,
  app,
  stage,
  time,
  filters,
  onFilter,
  actions,
  className,
}: {
  /** The card's name; its only tab's label when it has one. */
  title: string;
  tabs: readonly BreakdownTab<T>[];
  tab: T;
  onTab: (tab: T) => void;
  /** The dimension the rows are of (a tab can cover several, chosen in `actions`). */
  by: AnalyticsDimension;
  app: string;
  stage: string;
  time: TimeSearch;
  filters: AnalyticsFilters;
  onFilter: (dim: AnalyticsDimension, value: string) => void;
  /** Beside the tabs, e.g. a choice within the tab. */
  actions?: ReactNode;
  className?: string;
}) {
  const atom = breakdownAtom({ app, stage, time, by, f: filters });
  useAutoRefresh(atom, time.from === undefined);
  const result = useSticky(useAtomValue(atom));
  const active = filters.find((f) => f.dim === by)?.value;
  return (
    <section aria-label={title} className={cn('flex min-w-0 flex-col rounded-xl border bg-card', className)}>
      <header className="flex min-h-12 items-end gap-3 border-b px-5">
        {tabs.length > 1 ? (
          <Tabs value={tab} onValueChange={(v) => onTab(v as T)}>
            <TabsList aria-label={title} className="border-b-0">
              {tabs.map((t) => (
                <TabsTab key={t.value} value={t.value}>
                  {t.label}
                </TabsTab>
              ))}
            </TabsList>
          </Tabs>
        ) : (
          <h2 className="flex h-10 items-center text-sm font-semibold">{title}</h2>
        )}
        {actions && <div className="ml-auto flex h-10 items-center">{actions}</div>}
      </header>
      {AsyncResult.isSuccess(result) ? (
        <Rows response={result.value} by={by} active={active} waiting={result.waiting} onFilter={onFilter} />
      ) : result._tag === 'Failure' ? (
        <ErrorNotice error={result.cause} className="m-4" />
      ) : (
        <RowsSkeleton />
      )}
    </section>
  );
}

/** The height of `SHOWN` rows and the column header, so the card doesn't jump when they arrive. */
function RowsSkeleton() {
  return (
    <div aria-busy className="flex min-h-[19.5rem] flex-col gap-2 px-5 pt-3 pb-4">
      <Skeleton className="mb-1 h-4 w-24" />
      {Array.from({ length: SHOWN }, (_, i) => (
        <Skeleton key={i} className="h-7" style={{ width: `${92 - i * 9}%` }} />
      ))}
    </div>
  );
}

function Rows({
  response,
  by,
  active,
  waiting,
  onFilter,
}: {
  response: BreakdownResponse;
  by: AnalyticsDimension;
  active: string | undefined;
  waiting: boolean;
  onFilter: (dim: AnalyticsDimension, value: string) => void;
}) {
  const [all, setAll] = useState(false);
  const rows = response.rows;
  const count = countOf(by, rows);
  // Bounces exist only where the take-back line names the dimension; elsewhere the column is left out.
  const bounces = rows.some((r) => r.bounces !== undefined && r.sessions !== undefined);
  const max = Math.max(1, ...rows.map((r) => r[count] ?? 0));
  const shown = all ? rows : rows.slice(0, SHOWN);
  if (rows.length === 0)
    return <EmptyState title="Nothing in this range" className="min-h-[19.5rem] justify-center py-8" />;
  return (
    <div className={cn('flex min-h-[19.5rem] flex-col pb-2 transition-opacity', waiting && 'opacity-70')}>
      <div
        aria-hidden
        className="grid grid-cols-[minmax(0,1fr)_4.5rem] gap-x-3 px-5 pt-3 pb-1.5 text-xs font-medium text-muted-foreground data-[bounces]:grid-cols-[minmax(0,1fr)_4.5rem_4.5rem]"
        data-bounces={bounces || undefined}
      >
        <span>{DIMENSION_LABELS[by]}</span>
        <span className="text-right">{COUNT_LABEL[count]}</span>
        {bounces && <span className="text-right">Bounce</span>}
      </div>
      <ul
        aria-label={`${DIMENSION_LABELS[by]} by ${COUNT_LABEL[count].toLowerCase()}`}
        className="flex flex-col px-3"
      >
        {shown.map((r) => {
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
                className="group relative grid h-8 w-full cursor-default grid-cols-[minmax(0,1fr)_4.5rem] items-center gap-x-3 rounded-md px-2 text-left text-[13px] outline-hidden hover:bg-muted focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring focus-visible:outline-solid active:bg-accent data-[bounces]:grid-cols-[minmax(0,1fr)_4.5rem_4.5rem]"
              >
                <span
                  aria-hidden
                  className={cn(
                    'pointer-events-none absolute inset-y-1 left-0 rounded-[5px] transition-[width,background-color] duration-300 motion-reduce:transition-none',
                    on ? 'bg-info-mark/22' : 'bg-info-mark/10 group-hover:bg-info-mark/15',
                  )}
                  style={{ width: `${Math.max(1.5, (n / max) * 100)}%` }}
                />
                <ValueText dim={by} value={r.value} className={cn('relative', on && 'font-medium')} />
                <span className="relative text-right tabular">{fmtNum(n)}</span>
                {bounces && (
                  <span className="relative text-right text-muted-foreground tabular">
                    {rate === undefined ? '–' : fmtPct(rate, 0)}
                  </span>
                )}
              </button>
            </li>
          );
        })}
      </ul>
      {rows.length > SHOWN && (
        <div className="mt-auto px-5 pt-2">
          <Button variant="ghost" size="xs" onClick={() => setAll(!all)} aria-expanded={all}>
            {all ? 'Show fewer' : `Show all ${rows.length}`}
          </Button>
        </div>
      )}
    </div>
  );
}
