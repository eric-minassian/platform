/**
 * What frames a chart: its legend and notes, kept to one line so charts side
 * by side start their plots level, and what stands in its place before or
 * without data: a skeleton of its size while it loads, and a quiet line of
 * text when there's nothing to draw, never an empty frame of axes.
 */
import { Info } from 'lucide-react';
import { type ReactNode, useLayoutEffect, useRef, useState } from 'react';
import { frameMoving, onFrameSettled } from '../../lib/frame-motion.ts';
import { cn } from '../../lib/utils.ts';
import { Skeleton } from '../ui/skeleton.tsx';
import { Tip } from '../ui/tooltip.tsx';

/** The legend's line and the space under it: every chart keeps it, with one series or many. */
export const LEGEND_SLOT_PX = 28;

export interface LegendItem {
  readonly id: string;
  readonly label: string;
  readonly color: string;
  /** `dot` for a series drawn as dots alone (a daily cron's runs), not the chart's usual mark. */
  readonly mark?: 'dot' | undefined;
}

function Swatch({
  color,
  line,
  mark,
  className,
}: {
  color: string;
  line: boolean;
  mark?: LegendItem['mark'];
  className?: string;
}) {
  return (
    <span
      aria-hidden
      className={cn(
        'shrink-0',
        className,
        mark === 'dot' ? 'size-2 rounded-full' : line ? 'h-0.5 w-3 rounded-full' : 'size-2 rounded-[2px]',
      )}
      style={{ background: color }}
    />
  );
}

/** A series another is brought forward over: its key fades as its line does (`--chart-partial`). */
const faded = (color: string) => `color-mix(in srgb, ${color} var(--chart-partial), transparent)`;

function Item({ item, line, dim = false }: { item: LegendItem; line: boolean; dim?: boolean }) {
  return (
    <li
      className={cn(
        'flex min-w-0 shrink-0 items-center gap-1.5 transition-colors duration-200 motion-reduce:transition-none',
        dim && 'text-subtle',
      )}
    >
      <Swatch color={dim ? faded(item.color) : item.color} line={line} mark={item.mark} />
      <span className="max-w-56 truncate">{item.label}</span>
    </li>
  );
}

/** Gap between legend items (`gap-x-4`). */
const ITEM_GAP_PX = 16;

/**
 * A chart's legend on one line of its own (empty for one series: the title
 * names it, unless it's the one `of` several drawn), and at its end the
 * chart's `notes`. Series that don't fit fold into "+N", which lists them on
 * hover or focus: lines keep their place before a series drawn as a few dots.
 */
export function ChartLegend({
  items,
  line,
  of = items.length,
  notes = NO_NOTES,
  highlight,
}: {
  items: readonly LegendItem[];
  line: boolean;
  /** The series the chart brings forward (its `highlight`): the others' entries fade with their lines. */
  highlight?: string | undefined;
  /** How many series the chart has, drawn or not: the one job of three that failed is named. */
  of?: number;
  /** How the answer differs from what was asked: wider buckets, groups left out, dots. */
  notes?: readonly string[];
}) {
  const frame = useRef<HTMLDivElement>(null);
  const measure = useRef<HTMLUListElement>(null);
  const [kept, setKept] = useState<ReadonlySet<string> | undefined>();
  const shown = items.length > 1 || of > 1 ? items : [];

  // Which items fit beside a "+N": measured from an invisible copy of the whole line.
  useLayoutEffect(() => {
    const el = frame.current;
    const row = measure.current;
    if (!el || !row || items.length < 2) return undefined;
    const fit = () => {
      const width = el.getBoundingClientRect().width;
      const children = [...row.children] as HTMLElement[];
      const more = children.at(-1)!;
      const parts = children.slice(0, -1);
      const total = parts.reduce((n, p, i) => n + p.offsetWidth + (i ? ITEM_GAP_PX : 0), 0);
      if (total <= width) return setKept(undefined);
      // Lines first, then dots, each in order, while they fit beside the "+N".
      const order = items.map((item, i) => ({ item, i })).toSorted((a, b) => rank(a.item) - rank(b.item));
      const keep = new Set<string>();
      let used = more.offsetWidth;
      for (const { item, i } of order) {
        const w = parts[i]!.offsetWidth + ITEM_GAP_PX;
        if (used + w > width) break;
        keep.add(item.id);
        used += w;
      }
      setKept(keep);
    };
    fit();
    // Refit once the sidebar has finished folding, not on each of its frames (`lib/frame-motion.ts`).
    const observer = new ResizeObserver(() => {
      if (!frameMoving()) fit();
    });
    observer.observe(el);
    const off = onFrameSettled(fit);
    return () => {
      observer.disconnect();
      off();
    };
  }, [items]);

  const fitting = kept ? shown.filter((item) => kept.has(item.id)) : shown;
  const rest = kept ? shown.filter((item) => !kept.has(item.id)) : [];
  return (
    <div
      className="flex h-4 min-w-0 items-center gap-4 text-xs leading-4 text-muted-foreground"
      style={{ marginBottom: LEGEND_SLOT_PX - 16 }}
    >
      <div ref={frame} aria-hidden={shown.length === 0 || undefined} className="relative h-4 min-w-0 flex-1">
        {shown.length > 0 && (
          <>
            <div aria-hidden className="invisible absolute inset-x-0 top-0 h-0 overflow-hidden">
              <ul ref={measure} className="absolute flex gap-x-4 whitespace-nowrap">
                {shown.map((item) => (
                  <Item key={item.id} item={item} line={line} />
                ))}
                <li className="shrink-0 tabular">+{shown.length}</li>
              </ul>
            </div>
            <ul aria-label="Legend" className="flex gap-x-4 whitespace-nowrap">
              {fitting.map((item) => (
                <Item
                  key={item.id}
                  item={item}
                  line={line}
                  dim={highlight !== undefined && item.id !== highlight}
                />
              ))}
              {rest.length > 0 && (
                <li className="shrink-0">
                  <Tip
                    label={
                      <ul className="flex flex-col gap-1 py-0.5">
                        {rest.map((item) => (
                          <li key={item.id} className="flex items-center gap-1.5">
                            {/* Ringed: a dark series' swatch would vanish on the dark tooltip. */}
                            <Swatch
                              color={item.color}
                              line={line}
                              mark={item.mark}
                              className="ring-1 ring-background/40"
                            />
                            {item.label}
                          </li>
                        ))}
                      </ul>
                    }
                  >
                    <button
                      type="button"
                      className="rounded-sm tabular hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
                      aria-label={`${rest.length} more: ${rest.map((r) => r.label).join(', ')}`}
                    >
                      +{rest.length}
                    </button>
                  </Tip>
                </li>
              )}
            </ul>
          </>
        )}
      </div>
      {notes.length > 0 && <ChartNotes notes={notes} />}
    </div>
  );
}

const NO_NOTES: readonly string[] = [];

/** Which legend entries keep their place first: lines, the marks that fill the plot, then dots. */
const rank = (item: LegendItem): number => (item.mark === 'dot' ? 1 : 0);

/** A note's first letter capitalized, unless it starts with a name such as `p99`. */
const capitalized = (note: string): string =>
  /^p\d/.test(note) ? note : `${note.charAt(0).toUpperCase()}${note.slice(1)}`;

/** A note as a sentence: `1-hour buckets (low traffic).` */
export const sentence = (note: string): string => `${capitalized(note)}${/[.?!]$/.test(note) ? '' : '.'}`;

/**
 * A chart's notes at the end of its legend's line, so one arriving with an
 * answer moves nothing below it: the first (the wider buckets, when they're
 * wider) in words, and all of them on hover or focus.
 */
function ChartNotes({ notes }: { notes: readonly string[] }) {
  const all = notes.map(sentence).join(' ');
  const first = notes[0]!;
  return (
    <Tip label={all}>
      <button
        type="button"
        aria-label={all}
        className="flex max-w-[55%] min-w-0 shrink-0 items-center gap-1 rounded-sm hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
      >
        <span className="truncate">{capitalized(first)}</span>
        {notes.length > 1 && <Info aria-hidden className="size-3.5 shrink-0" />}
      </button>
    </Tip>
  );
}

export function ChartSkeleton({ height, className }: { height: number; className?: string }) {
  return <Skeleton aria-busy className={cn('w-full rounded-md bg-muted', className)} style={{ height }} />;
}

export function ChartEmpty({
  height,
  children = 'No data in this range',
  className,
}: {
  height: number;
  children?: ReactNode;
  className?: string;
}) {
  return (
    <div
      className={cn('grid place-items-center px-4 text-center text-[13px] text-muted-foreground', className)}
      style={{ height }}
    >
      {children}
    </div>
  );
}
