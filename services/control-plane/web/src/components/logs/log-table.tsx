/**
 * Log lines as a dense, windowed list: only the rows in view are drawn, so thousands scroll
 * smoothly, and the next page loads as the end comes into view. With `onSelect` it is a listbox: a
 * press or Enter opens a line, and while one is open the arrow keys move the selection with focus.
 */
import type { LogLine } from '@ericminassian/platform-core';
import { Listbox, ListboxItem, type ListboxController } from '@ui-sdk/react/listbox';
import { type ReactNode, type RefObject, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { timeFormat } from '../../lib/time.ts';
import { cn, keyed } from '../../lib/utils.ts';
import { Spinner } from '../ui/spinner.tsx';

/** A row's height: one line of columns, or two stacked lines in a narrow list. */
const ROW = 28;
const STACKED_ROW = 46;
const OVERSCAN = 20;

/**
 * Below this width (a phone) the columns leave the message a few characters, so each row stacks:
 * time and level on one line, the message on the full width under it.
 */
const STACK_BELOW = 480;

/** The scroller's position and size, read before paint so the first frame has the right layout. */
function useView(scroller: RefObject<HTMLDivElement | null>) {
  const [view, setView] = useState({ top: 0, height: 0, width: 0 });
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return undefined;
    const read = () => setView({ top: el.scrollTop, height: el.clientHeight, width: el.clientWidth });
    read();
    const resize = new ResizeObserver(read);
    resize.observe(el);
    el.addEventListener('scroll', read, { passive: true });
    return () => {
      resize.disconnect();
      el.removeEventListener('scroll', read);
    };
  }, [scroller]);
  return view;
}

/** How long a search runs before the list says so: quicker answers only dim it, without a flash. */
const SEARCHING_AFTER_MS = 400;

/** Whether `on` has held for `ms`. */
function useHeld(on: boolean, ms: number): boolean {
  const [held, setHeld] = useState(false);
  useEffect(() => {
    if (!on) return undefined;
    const id = setTimeout(() => setHeld(true), ms);
    return () => {
      clearTimeout(id);
      setHeld(false);
    };
  }, [on, ms]);
  return on && held;
}

/**
 * A slow search's cue at the list it will replace: a 2px bar sweeping its top
 * edge (still, under reduced motion), so ten seconds of dimmed rows don't read
 * as a frozen page. The word goes in the header row (`SearchingWord`), clear
 * of the rows' text.
 */
function Searching() {
  const bar = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = bar.current;
    if (!el || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return undefined;
    const sweep = el.animate([{ translate: '-100% 0' }, { translate: '250% 0' }], {
      duration: 1400,
      iterations: Infinity,
      easing: 'cubic-bezier(0.4, 0, 0.2, 1)',
    });
    return () => sweep.cancel();
  }, []);
  return (
    <div className="pointer-events-none absolute inset-x-0 top-0 z-10 h-0.5 animate-fade-in overflow-hidden bg-info-mark/15">
      <div ref={bar} className="h-full w-2/5 bg-info-mark motion-reduce:w-full motion-reduce:opacity-50" />
    </div>
  );
}

/** The search's word, at the end of the header row. */
function SearchingWord({ className }: { className?: string }) {
  return (
    <output
      className={cn(
        'flex animate-fade-in items-center gap-1.5 font-sans text-xs font-normal text-muted-foreground',
        className,
      )}
    >
      <Spinner className="size-3" />
      Searching…
    </output>
  );
}

/** Brings row `index` into view: by the least scroll for a neighbour, centered after a jump. */
function reveal(el: HTMLElement, index: number, row: number) {
  const top = index * row;
  const view = el.clientHeight;
  if (top >= el.scrollTop && top + row <= el.scrollTop + view) return;
  const near = top >= el.scrollTop - row && top <= el.scrollTop + view;
  if (!near) el.scrollTop = top - (view - row) / 2;
  else el.scrollTop = top < el.scrollTop ? top : top + row - view;
}

/** Each level's color in the volume chart, the facets and the rows: errors and warnings stand out of grey. */
export const LEVEL_COLORS: Record<string, string> = {
  error: 'var(--s5xx)',
  warn: 'var(--s4xx)',
  info: 'color-mix(in oklab, var(--subtle) 60%, transparent)',
  debug: 'color-mix(in oklab, var(--subtle) 35%, transparent)',
  system: 'var(--input)',
};

const LEVEL_TEXT: Record<string, string> = {
  error: 'text-bad',
  warn: 'text-warn',
  info: 'text-muted-foreground',
  debug: 'text-subtle',
  system: 'text-subtle',
};

/** Keys that follow a line as newer lines arrive above it (an index wouldn't). */
export const lineKeys = (lines: readonly LogLine[]): string[] =>
  keyed(lines, (l) => `${l.ts}|${l.stream}|${l.message}`).map((k) => k.key);

function highlight(text: string, q: string | undefined): ReactNode {
  const needle = q?.trim();
  if (!needle || needle.startsWith('{') || needle.startsWith('"') || needle.startsWith('?')) return text;
  const i = text.toLowerCase().indexOf(needle.toLowerCase());
  if (i < 0) return text;
  return (
    <>
      {text.slice(0, i)}
      <mark className="rounded-[2px] bg-warn-mark/35 text-foreground">
        {text.slice(i, i + needle.length)}
      </mark>
      {text.slice(i + needle.length)}
    </>
  );
}

/** Narrow lists (a detail panel beside them) drop the stream column. */
const COLS = {
  date: 'grid-cols-[9.25rem_3.75rem_minmax(0,1fr)] @2xl:grid-cols-[9.25rem_3.75rem_6rem_minmax(0,1fr)]',
  time: 'grid-cols-[6.5rem_3.75rem_minmax(0,1fr)] @2xl:grid-cols-[6.5rem_3.75rem_6rem_minmax(0,1fr)]',
};

/**
 * Errors and warnings sit on a tint of their color, so they stand out of a long list; a list of one
 * level (filtered to it) has nothing to stand out of, and goes untinted.
 */
const ROW_TINT: Record<string, string> = {
  error: 'bg-bad-mark/[0.07]',
  warn: 'bg-warn-mark/[0.08]',
};

const ROW_HOVER: Record<string, string> = {
  error: 'hover:bg-bad-mark/12',
  warn: 'hover:bg-warn-mark/14',
};

const rowLook = (level: string, stacked: boolean, tinted: boolean) =>
  cn(
    'absolute inset-x-0 px-5 outline-hidden',
    stacked ? 'flex flex-col justify-center gap-0.5' : 'grid items-center gap-3',
    tinted && ROW_TINT[level],
  );

function Level({ level }: { level: string }) {
  return (
    <span className={cn('flex items-center gap-1.5', LEVEL_TEXT[level] ?? 'text-muted-foreground')}>
      <span
        aria-hidden
        className="size-1.5 shrink-0 rounded-full"
        style={{ background: LEVEL_COLORS[level] ?? 'var(--subtle)' }}
      />
      {level}
    </span>
  );
}

function Cells({
  line,
  q,
  time,
  stacked,
}: {
  line: LogLine;
  q: string | undefined;
  time: (ts: string) => string;
  stacked: boolean;
}) {
  const level = line.level ?? 'info';
  const message = (
    <span className={cn('truncate', level === 'system' ? 'text-subtle' : 'text-foreground')}>
      {highlight(line.message, q)}
    </span>
  );
  if (stacked) {
    return (
      <>
        <span className="flex min-w-0 items-center gap-3 text-[11px] leading-4">
          <span className="shrink-0 text-muted-foreground tabular">{time(line.ts)}</span>
          <Level level={level} />
          <span className="truncate text-subtle">{line.stream}</span>
        </span>
        {message}
      </>
    );
  }
  return (
    <>
      <span className="truncate text-muted-foreground tabular">{time(line.ts)}</span>
      <Level level={level} />
      <span className="hidden truncate text-muted-foreground @2xl:block">{line.stream}</span>
      {message}
    </>
  );
}

export function LogTable({
  lines,
  keys = lineKeys(lines),
  q,
  utc,
  selected,
  onSelect,
  following = false,
  controller,
  hasMore,
  loadingMore,
  onLoadMore,
  className,
  empty,
  withDate = true,
  label = 'Log lines',
  stale = false,
  tinted = true,
}: {
  lines: readonly LogLine[];
  /** Each line's key, from `lineKeys(lines)`. */
  keys?: readonly string[];
  q?: string | undefined;
  utc: boolean;
  /** The open line's key: marked, and kept in view as it changes. */
  selected?: string | undefined;
  /** Makes the list a listbox whose choice opens a line. */
  onSelect?: (line: LogLine, key: string) => void;
  /** Whether moving focus through the list moves the selection with it (a line is open). */
  following?: boolean;
  controller?: ListboxController | undefined;
  hasMore?: boolean;
  loadingMore?: boolean;
  onLoadMore?: () => void;
  className?: string;
  empty?: ReactNode;
  /** Show the day too (windows longer than a day); otherwise only the time. */
  withDate?: boolean;
  label?: string;
  /** The lines are the last answer standing in while new filters load: shown dimmed. */
  stale?: boolean;
  /** Errors and warnings on a tint: off when the lines are all one level. */
  tinted?: boolean;
}) {
  const scroller = useRef<HTMLDivElement>(null);
  const searching = useHeld(stale, SEARCHING_AFTER_MS);
  const count = lines.length + (hasMore ? 1 : 0);
  const view = useView(scroller);
  const stacked = view.width > 0 && view.width < STACK_BELOW;
  const row = stacked ? STACKED_ROW : ROW;
  // The rows to draw: those in view and some either side. Every row is `row` tall, so where each
  // sits follows from its index.
  const first = Math.max(0, Math.floor(view.top / row) - OVERSCAN);
  const last = Math.min(count - 1, Math.ceil((view.top + view.height) / row) + OVERSCAN);
  useEffect(() => {
    if (hasMore && !loadingMore && last >= lines.length - 1) onLoadMore?.();
  }, [hasMore, loadingMore, last, lines.length, onLoadMore]);

  const items = useMemo(() => lines.map((l, i) => ({ value: keys[i]!, label: l.message })), [lines, keys]);
  const selectedIndex = selected === undefined ? -1 : keys.indexOf(selected);
  // A selection moved from outside the list (the panel's keys) scrolls to its row, and the list's
  // tab stop follows it once the row is drawn, so Tab and closing the panel land there. Only a new
  // selection scrolls: lines loading or arriving leave the scroll position alone.
  const shown = useRef<string | undefined>(undefined);
  const pending = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (selected === shown.current) return;
    shown.current = selected;
    const el = scroller.current;
    if (!el || selected === undefined || selectedIndex < 0) return;
    if (!el.contains(document.activeElement)) reveal(el, selectedIndex, row);
    pending.current = selected;
  }, [selected, selectedIndex, row]);
  useEffect(() => {
    const key = pending.current;
    if (!controller || key === undefined || selectedIndex < first || selectedIndex > last) return;
    pending.current = undefined;
    if (!scroller.current?.contains(document.activeElement)) controller.highlight(key);
  }, [controller, selectedIndex, first, last]);

  const rows = Array.from(
    { length: Math.max(0, Math.min(last, lines.length - 1) - first + 1) },
    (_, n) => first + n,
  );
  const time = timeFormat(utc, {
    ...(withDate ? { month: 'short', day: 'numeric' } : {}),
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    fractionalSecondDigits: 3,
  });
  const cols = withDate ? COLS.date : COLS.time;
  const byKey = (key: string | null) => {
    const i = key === null ? -1 : keys.indexOf(key);
    return i < 0 ? undefined : { line: lines[i]!, key: keys[i]! };
  };

  return (
    <div className={cn('@container flex min-h-0 flex-col font-mono text-[12px]', className)}>
      {/* Stacked rows have no columns to head. */}
      {!stacked && (
        <div
          className={cn(
            'grid h-8 shrink-0 items-center gap-3 border-b px-5 font-sans text-xs font-medium text-muted-foreground',
            cols,
          )}
        >
          <span aria-hidden>Time</span>
          <span aria-hidden>Level</span>
          <span aria-hidden className="hidden @2xl:block">
            Stream
          </span>
          <span className="flex min-w-0 items-center justify-between gap-3">
            <span aria-hidden>Message</span>
            {searching && <SearchingWord />}
          </span>
        </div>
      )}
      {/* The cue sits on the list's frame, not in it: it neither scrolls nor dims with the rows. */}
      <div className="relative flex min-h-0 flex-1 flex-col">
        {searching && <Searching />}
        {/* Stacked, the word sits at the end of the first row's short line (time, level, stream). */}
        {searching && stacked && (
          <SearchingWord className="absolute top-0 right-0 z-10 h-[22px] rounded-bl-md bg-card pr-5 pl-2" />
        )}
        <div
          ref={scroller}
          aria-busy={stale || undefined}
          className={cn(
            'relative min-h-0 flex-1 overflow-y-auto transition-opacity duration-200',
            stale && 'opacity-60',
          )}
        >
          {lines.length === 0 ? (
            <div className="font-sans">{empty}</div>
          ) : onSelect ? (
            <Listbox
              aria-label={label}
              activation="manual"
              value={selected ?? null}
              items={items}
              controller={controller}
              onValueChange={(key) => {
                const hit = byKey(key);
                if (hit) onSelect(hit.line, hit.key);
              }}
              onHighlight={(key, { index }) => {
                if (index >= 0 && scroller.current) reveal(scroller.current, index, row);
                const hit = following && key !== selected ? byKey(key) : undefined;
                if (hit) onSelect(hit.line, hit.key);
              }}
              className="relative w-full outline-hidden"
              style={{ height: lines.length * row }}
            >
              {rows.map((index) => {
                const line = lines[index]!;
                const level = line.level ?? 'info';
                return (
                  <ListboxItem
                    key={keys[index]}
                    value={keys[index]!}
                    index={index}
                    label={line.message}
                    className={cn(
                      rowLook(level, stacked, tinted),
                      !stacked && cols,
                      (tinted && ROW_HOVER[level]) || 'hover:bg-muted',
                      'cursor-default focus-visible:outline-2 focus-visible:outline-solid focus-visible:-outline-offset-2 focus-visible:outline-ring data-selected:bg-accent data-selected:shadow-[inset_2px_0_0_var(--foreground)]',
                    )}
                    style={{ top: index * row, height: row }}
                  >
                    <Cells line={line} q={q} time={time} stacked={stacked} />
                  </ListboxItem>
                );
              })}
            </Listbox>
          ) : (
            <ol aria-label={label} className="relative w-full" style={{ height: lines.length * row }}>
              {rows.map((index) => {
                const line = lines[index]!;
                const level = line.level ?? 'info';
                const current = index === selectedIndex;
                return (
                  <li
                    key={keys[index]}
                    aria-current={current || undefined}
                    className={cn(
                      rowLook(level, stacked, tinted),
                      !stacked && cols,
                      current && 'bg-accent shadow-[inset_2px_0_0_var(--foreground)]',
                    )}
                    style={{ top: index * row, height: row }}
                  >
                    <Cells line={line} q={q} time={time} stacked={stacked} />
                  </li>
                );
              })}
            </ol>
          )}
          {hasMore && lines.length > 0 && (
            <div
              className="flex items-center gap-2 px-5 font-sans text-xs text-muted-foreground"
              style={{ height: row }}
            >
              <Spinner className="size-3" /> Loading older lines
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
