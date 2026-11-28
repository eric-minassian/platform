import { Link, type LinkProps } from '@tanstack/react-router';
/**
 * The building blocks every page uses: its header, cards, figures, status,
 * and the loading, error and empty states of a query.
 */
import { Cause } from 'effect';
import { HttpClient } from 'effect/http';
import { AsyncResult } from 'effect/reactivity';
import { ArrowLeft, CircleAlert, RotateCw } from 'lucide-react';
import {
  Children,
  type ComponentProps,
  type ReactNode,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { errorMessage } from '../client.ts';
import { retryAll, useActivity } from '../lib/activity.ts';
import { isStandIn, useAppName, useStage } from '../lib/hooks.ts';
import { cn } from '../lib/utils.ts';
import { HeldWindow, heldFade } from './charts/chart-group.tsx';
import { Button } from './ui/button.tsx';
import { Skeleton } from './ui/skeleton.tsx';

/**
 * Back to the list a detail page belongs to, on phones: wider screens show the
 * list in the top bar's breadcrumb.
 */
export function BackLink({ children, ...link }: LinkProps & { children: ReactNode }) {
  return (
    <Link
      {...link}
      className="-mb-2 inline-flex w-fit items-center gap-1.5 rounded-sm text-sm text-muted-foreground outline-hidden hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-solid sm:hidden"
    >
      <ArrowLeft aria-hidden className="size-4" />
      {children}
    </Link>
  );
}

export function PageHeader({
  title,
  description,
  actions,
  children,
}: {
  title: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <header className="flex flex-wrap items-end gap-x-6 gap-y-3 pb-1">
      {/* A basis of its own, so narrow screens wrap the actions under the title instead of squeezing it. */}
      <div className="min-w-0 flex-1 basis-64">
        <h1 className="flex min-w-0 items-center gap-3 text-2xl font-semibold tracking-tight text-balance">
          {title}
        </h1>
        {description && <div className="mt-1.5 text-sm text-pretty text-muted-foreground">{description}</div>}
        {children}
      </div>
      {actions && <div className="flex shrink-0 flex-wrap items-center gap-2">{actions}</div>}
    </header>
  );
}

/** A titled section of a page without a box around it, for lists that carry their own; a region named by its title. */
export function Section({
  title,
  description,
  actions,
  children,
  className,
}: {
  title: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  const heading = useId();
  return (
    <section aria-labelledby={heading} className={cn('flex min-w-0 flex-col gap-3', className)}>
      <header className="flex flex-wrap items-end gap-x-4 gap-y-1">
        <div className="min-w-0 flex-1 basis-48">
          <h2 id={heading} className="text-base font-semibold tracking-tight">
            {title}
          </h2>
          {description && <p className="mt-0.5 text-[13px] text-muted-foreground">{description}</p>}
        </div>
        {actions && <div className="flex items-center gap-2">{actions}</div>}
      </header>
      {children}
    </section>
  );
}

/** A bordered card with an optional header row. */
export function Panel({
  title,
  description,
  actions,
  children,
  className,
  bodyClassName,
  flush = false,
  footer,
  actionsFill = false,
}: {
  title?: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
  className?: string;
  bodyClassName?: string;
  /** Content runs edge to edge (tables, lists). */
  flush?: boolean;
  /** A tinted band under the content, for notes and actions. */
  footer?: ReactNode;
  /** The actions are inputs (a filter, a search): on phones they take a full row under the title. */
  actionsFill?: boolean;
}) {
  return (
    <section className={cn('flex min-w-0 flex-col rounded-xl border bg-card', className)}>
      {(title || actions) && (
        <header className="flex min-h-12 flex-wrap items-center gap-x-3 gap-y-2 px-5 pt-4 pb-2">
          <div className="min-w-0 flex-1 basis-48">
            {title && <h2 className="truncate text-[15px] font-semibold tracking-tight">{title}</h2>}
            {description && (
              <p className="mt-0.5 text-[13px] text-pretty text-muted-foreground sm:truncate">
                {description}
              </p>
            )}
          </div>
          {actions && (
            <div
              className={cn(
                // -my-1: a button is taller than the title line; it mustn't make this header taller than the next card's.
                '-my-1 flex flex-wrap items-center gap-1.5',
                actionsFill && 'max-sm:basis-full max-sm:[&>*]:min-w-0 max-sm:[&>*]:flex-1',
              )}
            >
              {actions}
            </div>
          )}
        </header>
      )}
      <div
        className={cn(
          'min-w-0 flex-1',
          flush ? 'pb-1' : 'px-5 pb-5',
          !title && !actions && !flush && 'pt-5',
          bodyClassName,
        )}
      >
        {children}
      </div>
      {footer && (
        <footer className="flex flex-wrap items-center gap-2 rounded-b-xl border-t bg-muted px-5 py-3 text-[13px] text-muted-foreground">
          {footer}
        </footer>
      )}
    </section>
  );
}

/**
 * Columns for a count of figures, by the room the page has: all in one row,
 * or two columns with a last odd figure spanning both — never a lone figure
 * on the last row.
 */
const STATS_COLUMNS: Record<number, string> = {
  1: 'grid-cols-1',
  2: 'grid-cols-2',
  3: 'grid-cols-1 @min-[30rem]:grid-cols-3',
  // On a phone (under 26rem) one figure a row: two side by side leave one's note wrapping beside
  // the other's.
  4: 'grid-cols-1 @min-[26rem]:grid-cols-2 @min-[44rem]:grid-cols-4',
  5: 'grid-cols-1 @min-[26rem]:grid-cols-2 @min-[26rem]:@max-[52rem]:[&>*:last-child]:col-span-2 @min-[52rem]:grid-cols-5',
};

/** Figures side by side in one card, divided by hairlines; they wrap to a grid on narrow screens. */
export function Stats({ children, className }: { children: ReactNode; className?: string }) {
  const count = Children.toArray(children).length;
  return (
    <section
      className={cn(
        'grid min-w-0 overflow-hidden rounded-xl border bg-card',
        STATS_COLUMNS[count] ?? 'grid-cols-2 sm:grid-cols-[repeat(auto-fit,minmax(10rem,1fr))]',
        '[&>*]:-mt-px [&>*]:-ml-px [&>*]:border-t [&>*]:border-l',
        className,
      )}
    >
      {children}
    </section>
  );
}

/** One figure with its label, an optional note and a small trend. In `Stats` it draws no box of its own. */
export function Stat({
  label,
  value,
  note,
  tone,
  trend,
  className,
}: {
  label: ReactNode;
  value: ReactNode;
  note?: ReactNode;
  tone?: Tone | undefined;
  trend?: ReactNode;
  className?: string;
}) {
  return (
    <div className={cn('grid min-w-0 grid-cols-[1fr_auto] content-start gap-x-3 px-5 py-4', className)}>
      <div className="col-span-2 truncate text-[13px] text-muted-foreground">{label}</div>
      {/* The figure stays in the text color; a status shows as a dot beside it, never as a red number. */}
      <div className="col-start-1 row-start-2 mt-1 flex min-w-0 items-center gap-2 text-xl leading-7 font-semibold tracking-tight tabular">
        {tone && tone !== 'muted' && (
          <span aria-hidden className={cn('size-2 shrink-0 rounded-full', TONE_DOT[tone])} />
        )}
        <span className="truncate">{value}</span>
      </div>
      {/* Hidden where the figure would have to truncate to make room for it. */}
      {trend && <div className="col-start-2 row-start-2 hidden self-end pb-1 xl:block">{trend}</div>}
      {/* Notes wrap rather than cut off: a strip's cells grow together, row by row. */}
      {note && <div className="col-span-2 mt-0.5 text-xs text-pretty text-muted-foreground">{note}</div>}
    </div>
  );
}

export type Tone = 'ok' | 'warn' | 'bad' | 'info' | 'muted';

const TONE_PILL: Record<Tone, string> = {
  ok: 'bg-ok-mark/12 text-ok',
  warn: 'bg-warn-mark/15 text-warn',
  bad: 'bg-bad-mark/12 text-bad',
  info: 'bg-info-mark/12 text-info',
  muted: 'bg-accent text-muted-foreground',
};

/** A status's color for text that names it in words ("Good", "Poor"), beside its dot or label. */
export const TONE_TEXT: Record<Tone, string> = {
  ok: 'text-ok',
  warn: 'text-warn',
  bad: 'text-bad',
  info: 'text-info',
  muted: 'text-muted-foreground',
};

const TONE_DOT: Record<Tone, string> = {
  ok: 'bg-ok-mark',
  warn: 'bg-warn-mark',
  bad: 'bg-bad-mark',
  info: 'bg-info-mark',
  muted: 'bg-subtle',
};

/** A status in words, with its color as a second cue. */
export function StatusPill({
  tone,
  children,
  className,
}: {
  tone: Tone;
  children: ReactNode;
  className?: string;
}) {
  return (
    <span
      className={cn(
        'inline-flex h-5 shrink-0 items-center gap-1.5 rounded-full px-2 text-xs font-medium whitespace-nowrap',
        TONE_PILL[tone],
        className,
      )}
    >
      <span className={cn('size-1.5 rounded-full', TONE_DOT[tone])} />
      {children}
    </span>
  );
}

/** A status as a dot and its word, the way Vercel lists a deployment's state. */
export function StatusText({
  tone,
  children,
  className,
}: {
  tone: Tone;
  children: ReactNode;
  className?: string;
}) {
  return (
    <span className={cn('inline-flex items-center gap-2 whitespace-nowrap', className)}>
      <span className={cn('size-2 shrink-0 rounded-full', TONE_DOT[tone])} />
      {children}
    </span>
  );
}

/**
 * A number past its threshold, in a table: the figure stays in the text color
 * and a small dot carries the status, as in the figures strips.
 */
export function Flagged({ tone, children }: { tone: Tone | undefined; children: ReactNode }) {
  return (
    <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
      {tone && tone !== 'muted' && (
        <span aria-hidden className={cn('size-1.5 rounded-full', TONE_DOT[tone])} />
      )}
      {children}
    </span>
  );
}

export function StatusDot({ tone, className, label }: { tone: Tone; className?: string; label?: string }) {
  return (
    <span
      role={label ? 'img' : undefined}
      aria-label={label}
      title={label}
      className={cn('inline-block size-2 shrink-0 rounded-full', TONE_DOT[tone], className)}
    />
  );
}

/** How a deployment, stage or job status reads. */
export function statusTone(status: string): Tone {
  if (['succeeded', 'active', 'ok', 'up', 'resolved'].includes(status)) return 'ok';
  if (['failed', 'error', 'open', 'alarm', 'down'].includes(status)) return 'bad';
  if (['running', 'queued', 'deploying', 'destroying', 'awaiting_upload', 'pending'].includes(status))
    return 'info';
  if (['rolled_back', 'ignored', 'no_data'].includes(status)) return 'warn';
  return 'muted';
}

export function EmptyState({
  title,
  children,
  action,
  icon,
  className,
}: {
  title: ReactNode;
  children?: ReactNode;
  action?: ReactNode;
  icon?: ReactNode;
  className?: string;
}) {
  return (
    <div className={cn('flex flex-col items-center gap-2 px-6 py-12 text-center', className)}>
      {icon && (
        <div className="mb-2 grid size-10 place-items-center rounded-lg border bg-background text-muted-foreground shadow-[0_1px_2px_rgb(0_0_0/0.04)] [&>svg]:size-5">
          {icon}
        </div>
      )}
      <p className="text-sm font-medium">{title}</p>
      {children && <div className="max-w-md text-sm text-pretty text-muted-foreground">{children}</div>}
      {action && <div className="pt-2">{action}</div>}
    </div>
  );
}

export function ErrorNotice({ error, className }: { error: unknown; className?: string }) {
  return (
    <div
      role="alert"
      className={cn(
        'flex items-start gap-2 rounded-lg border border-bad-mark/30 bg-bad-mark/8 px-3 py-2.5 text-sm text-bad',
        className,
      )}
    >
      <CircleAlert className="mt-0.5 size-4 shrink-0" />
      <span className="min-w-0 break-words">{errorMessage(error)}</span>
    </div>
  );
}

/** A notice about the page's subject: something to know, to fix soon (`warn`), or wrong now (`bad`). */
export function Notice({
  tone = 'info',
  children,
  action,
  className,
}: {
  tone?: 'info' | 'warn' | 'bad';
  children: ReactNode;
  action?: ReactNode;
  className?: string;
}) {
  return (
    <div
      className={cn(
        'flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg border px-3.5 py-2.5 text-sm',
        tone === 'warn'
          ? 'border-warn-mark/40 bg-warn-mark/8 text-warn'
          : tone === 'bad'
            ? 'border-bad-mark/30 bg-bad-mark/6 text-bad'
            : 'border-info-mark/30 bg-info-mark/8 text-info',
        className,
      )}
    >
      <div className="min-w-0 flex-1 [&_code]:font-mono [&_code]:text-[13px]">{children}</div>
      {action}
    </div>
  );
}

/**
 * A scrolling list whose edges fade while more is past them (below, or above
 * once scrolled), so a row cut off by the card reads as "there's more", not as
 * the last one.
 *
 * `floor`: in a size-contained slot (one that takes its height from a
 * neighbour), the list still asks for this much, or its content's height if
 * that's less — a short list never stretches its row with empty space.
 */
export function ScrollFade({
  children,
  className,
  floor,
}: {
  children: ReactNode;
  className?: string;
  floor?: number;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [more, setMore] = useState(false);
  const [above, setAbove] = useState(false);
  const [minHeight, setMinHeight] = useState<number | undefined>(undefined);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return undefined;
    const check = () => {
      setMore(el.scrollTop + el.clientHeight < el.scrollHeight - 1);
      setAbove(el.scrollTop > 1);
      const content = el.firstElementChild?.scrollHeight;
      if (floor !== undefined && content !== undefined) setMinHeight(Math.min(content, floor));
    };
    check();
    el.addEventListener('scroll', check, { passive: true });
    const resized = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(check);
    resized?.observe(el);
    if (el.firstElementChild) resized?.observe(el.firstElementChild);
    return () => {
      el.removeEventListener('scroll', check);
      resized?.disconnect();
    };
  }, [floor]);
  return (
    <div
      ref={ref}
      style={minHeight === undefined ? undefined : { minHeight }}
      className={cn(
        'overflow-y-auto',
        more && !above && 'mask-[linear-gradient(to_bottom,#000_calc(100%-3rem),transparent)]',
        above && !more && 'mask-[linear-gradient(to_bottom,transparent,#000_1.5rem)]',
        above &&
          more &&
          'mask-[linear-gradient(to_bottom,transparent,#000_1.5rem,#000_calc(100%-3rem),transparent)]',
        className,
      )}
    >
      {children}
    </div>
  );
}

/** A placeholder the size of what's loading, so the page doesn't jump when it arrives. */
export function Loading({ className, rows = 0 }: { className?: string; rows?: number }) {
  if (rows) {
    return (
      <div className={cn('flex flex-col', className)} aria-busy>
        {Array.from({ length: rows }, (_, i) => (
          <div key={i} className="flex h-12 items-center gap-4 border-b px-5 last:border-0">
            <Skeleton className="h-3.5 w-1/4" />
            <Skeleton className="h-3.5 flex-1" />
            <Skeleton className="h-3.5 w-16" />
          </div>
        ))}
      </div>
    );
  }
  return <Skeleton aria-busy className={cn('h-40 w-full', className)} />;
}

/** A page's content while its read loads: a card of rows, the shape most pages have. */
export function PanelLoading({ rows = 5, className }: { rows?: number; className?: string }) {
  return (
    <div aria-busy className={cn('rounded-xl border bg-card', className)}>
      <div className="px-5 pt-4 pb-3">
        <Skeleton className="h-4 w-40" />
      </div>
      <div className="border-t">
        <Loading rows={rows} />
      </div>
    </div>
  );
}

/** A figure still loading, in place of its value: never a dash or a zero that reads as an answer. */
export function PendingFigure() {
  return <Skeleton aria-busy className="my-0.5 h-6 w-14" />;
}

/** A figure's note still loading: a bar in its line, which keeps the cell's height. */
export function PendingNote() {
  return (
    <span aria-busy className="flex h-4 items-center">
      <Skeleton className="h-2.5 w-28" />
    </span>
  );
}

/** `Stats` whose read failed: the strip keeps its frame, the error sits inside it. */
export function StatsError({ error, className }: { error: unknown; className?: string }) {
  return (
    <div className={cn('rounded-xl border bg-card', className)}>
      <LoadError error={error} className="py-6" />
    </div>
  );
}

/** `Stats` while their figures load: the same cells, label and figure as bars. */
export function StatsLoading({ count, className }: { count: number; className?: string }) {
  return (
    <Stats className={className}>
      {Array.from({ length: count }, (_, i) => (
        // The same line boxes as a `Stat` (a zero-width space holds each text line's height), so
        // the strip is exactly as tall loading as loaded.
        <div key={i} aria-busy className="flex flex-col px-5 py-4">
          <div className="flex items-center text-[13px]">
            {'\u200b'}
            <Skeleton className="h-3 w-20" />
          </div>
          <div className="mt-1 flex h-7 items-center">
            <Skeleton className="h-5 w-16" />
          </div>
          <div className="mt-0.5 flex items-center text-xs">
            {'\u200b'}
            <Skeleton className="h-2.5 w-28" />
          </div>
        </div>
      ))}
    </Stats>
  );
}

/**
 * A table's placeholder: its header and `rows` rows at the table's own row
 * height, so the table takes the same room when it arrives.
 */
export function TableLoading({ rows, rowHeight = 45 }: { rows: number; rowHeight?: number }) {
  return (
    <div aria-busy className="px-5">
      <div className="flex h-10 items-center border-b">
        <Skeleton className="h-3 w-24" />
      </div>
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className="flex items-center border-b last:border-0" style={{ height: rowHeight }}>
          <Skeleton className="h-4" style={{ width: `${88 - (i % 3) * 14}%` }} />
        </div>
      ))}
    </div>
  );
}

/**
 * A read that failed with nothing to show instead: quiet, in place of what
 * it would have shown. A network or server failure offers Retry (the top bar
 * says the API is failing); a refused request shows the server's reason.
 */
export function LoadError({ error, className }: { error: unknown; className?: string }) {
  const transient = HttpClient.isTransientError(Cause.isCause(error) ? Cause.squash(error) : error);
  const { failing } = useActivity();
  // The top bar already says reads are failing, with Retry: each card only marks its gap.
  if (transient && failing) {
    return (
      <div
        role="alert"
        className={cn('flex items-center justify-center gap-2 px-6 py-10 text-[13px] text-subtle', className)}
      >
        <CircleAlert aria-hidden className="size-4" />
        Couldn't load this
      </div>
    );
  }
  return (
    <div role="alert" className={cn('flex flex-col items-center gap-1 px-6 py-10 text-center', className)}>
      <CircleAlert aria-hidden className="mb-1 size-5 text-subtle" />
      <p className="text-sm font-medium">Couldn't load this</p>
      <p className="max-w-sm text-[13px] text-pretty text-muted-foreground">{errorMessage(error)}</p>
      {transient && (
        <Button variant="outline" size="sm" className="mt-2" onClick={retryAll}>
          <RotateCw />
          Retry
        </Button>
      )}
    </div>
  );
}

/**
 * A query's value, or its loading and error states. A refresh keeps the
 * value on screen as it is (the top bar shows that reads are in flight, and
 * when they fail). A new key in the same app and stage (another window, other
 * filters) keeps the last value, dimmed, until its own arrives.
 */
export function Loaded<A, E>({
  result,
  children,
  loading,
  renderFailure,
  dimStale = true,
}: {
  result: AsyncResult.AsyncResult<A, E>;
  children: (value: A) => ReactNode;
  loading?: ReactNode;
  /** `false` when the children dim their own parts (only some depend on the key that changed). */
  dimStale?: boolean;
  /** The failed read in the frame its value would have had (`StatsError` for figures). */
  renderFailure?: (error: unknown) => ReactNode;
}) {
  const scope = `${useAppName() ?? ''}/${useStage()}`;
  const [kept, setKept] = useState<{ scope: string; value: A } | undefined>();
  // Remembering the latest value is derived state, updated while rendering.
  if (
    AsyncResult.isSuccess(result) &&
    (kept === undefined || kept.value !== result.value || kept.scope !== scope)
  ) {
    setKept({ scope, value: result.value });
  }
  const last = kept?.scope === scope ? kept : undefined;
  // A held value's charts keep drawing the window it was read for (`HeldWindow` at the root of
  // each branch that shows a value, so what it remembers survives a switch between them).
  return AsyncResult.match(result, {
    onInitial: () =>
      last ? (
        <HeldWindow held>
          <div aria-busy className={heldFade(true)}>
            {children(last.value)}
          </div>
        </HeldWindow>
      ) : (
        <>{loading ?? <PanelLoading />}</>
      ),
    onFailure: ({ cause, previousSuccess }) =>
      previousSuccess._tag === 'Some' ? (
        <HeldWindow held={false}>{children(previousSuccess.value.value)}</HeldWindow>
      ) : renderFailure ? (
        <>{renderFailure(cause)}</>
      ) : (
        <LoadError error={cause} />
      ),
    onSuccess: ({ value }) => (
      <HeldWindow held={isStandIn(result)}>
        <div aria-busy={isStandIn(result) || undefined} className={heldFade(dimStale && isStandIn(result))}>
          {children(value)}
        </div>
      </HeldWindow>
    ),
  });
}

export function Mono({ className, ...props }: ComponentProps<'span'>) {
  return <span className={cn('font-mono text-[0.8125rem]', className)} {...props} />;
}

/** A `METHOD /route` with the method set apart. */
export function RouteLabel({ route, className }: { route: string; className?: string }) {
  const space = route.indexOf(' ');
  const method = space > 0 ? route.slice(0, space) : undefined;
  const path = space > 0 ? route.slice(space + 1) : route;
  return (
    <span className={cn('inline-flex min-w-0 items-baseline gap-1.5', className)}>
      {method && <span className="font-mono text-[0.6875rem] font-medium text-subtle">{method}</span>}
      <span className="truncate font-mono text-[0.8125rem]">{path}</span>
    </span>
  );
}

/** Label and value pairs, for the facts about one thing. */
export function Facts({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <dl className={cn('grid grid-cols-[minmax(7rem,auto)_1fr] gap-x-6 gap-y-2.5 text-sm', className)}>
      {children}
    </dl>
  );
}

export function Fact({ label, children }: { label: ReactNode; children: ReactNode }) {
  return (
    <>
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="min-w-0 break-words">{children}</dd>
    </>
  );
}

/** A label over its value, for the facts about one thing laid out in a grid. */
export function Detail({
  label,
  children,
  className,
}: {
  label: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return (
    <div className={cn('flex min-w-0 flex-col gap-1.5', className)}>
      <div className="text-[13px] text-muted-foreground">{label}</div>
      <div className="min-w-0 text-sm font-medium">{children}</div>
    </div>
  );
}
