import { DateInput as DateInputPart, DateInputSegment } from '@ui-sdk/react/date-input';
import type { DateInputGranularity, DateInputSegmentData, HourCycle } from '@ui-sdk/react/date-input';
import { cn } from 'cn';
import { type ComponentProps, useMemo } from 'react';

const sizes = {
  sm: 'h-7 px-2 text-[13px]',
  default: 'h-8 px-2.5 text-sm',
} as const;

const editable =
  'field-sizing-content rounded-[3px] bg-transparent px-px text-center caret-transparent outline-hidden placeholder:text-subtle focus:bg-accent focus:text-foreground';

/**
 * How the console writes a date in this locale (`fmtDateTime`: "Nov 27,
 * 2026, 17:55"): the month's short name, and the text between each pair of
 * parts. The input's own parts are numeric ("11/27/2026"), so it borrows these.
 */
function useDateWords(locale: string | undefined, granularity: DateInputGranularity, hourCycle?: HourCycle) {
  return useMemo(() => {
    const time = granularity !== 'day';
    const format = new Intl.DateTimeFormat(locale, {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
      ...(time && { hour: '2-digit', minute: '2-digit' }),
      ...(granularity === 'second' && { second: '2-digit' }),
      ...(time && hourCycle && { hourCycle: hourCycle === 24 ? 'h23' : 'h12' }),
    });
    const parts = format.formatToParts(new Date(2026, 10, 27, 17, 55, 30));
    const between = new Map<string, string>();
    parts.forEach((p, i) => {
      const [before, after] = [parts[i - 1], parts[i + 1]];
      if (p.type === 'literal' && before && after) between.set(`${before.type}>${after.type}`, p.value);
    });
    // Each name as it reads inside a date, which some languages inflect.
    const months = Array.from(
      { length: 12 },
      (_, m) => format.formatToParts(new Date(2026, m, 15)).find((p) => p.type === 'month')?.value ?? '',
    );
    return { between, months };
  }, [locale, granularity, hourCycle]);
}

/**
 * The month as its name, drawn over the numeric part. Typing still goes to
 * that part (digits, arrow keys), which shows while it has focus, and
 * assistive technology reads its number.
 */
function MonthSegment({ segment, name }: { segment: DateInputSegmentData; name: string | undefined }) {
  return (
    <span className="inline-grid">
      <DateInputSegment
        segment={segment}
        className={cn(editable, 'peer col-start-1 row-start-1 w-full', name && 'text-transparent')}
      />
      {name && (
        <span
          aria-hidden
          className="pointer-events-none col-start-1 row-start-1 px-px text-center peer-focus:invisible"
        >
          {name}
        </span>
      )}
    </span>
  );
}

/**
 * A date, or a date and time with `granularity`, typed a part at a time in
 * the locale's order and written the way the console writes dates elsewhere.
 * It draws the same box as `Input`; the part being typed in is highlighted,
 * the way a native date field marks it.
 */
function DateInput({
  className,
  size = 'default',
  ...props
}: Omit<ComponentProps<typeof DateInputPart>, 'className' | 'children'> & {
  className?: string;
  size?: keyof typeof sizes;
}) {
  const words = useDateWords(props.locale, props.granularity ?? 'day', props.hourCycle);
  return (
    <DateInputPart
      className={cn(
        'flex w-full min-w-0 items-center rounded-md border border-input bg-background text-foreground tabular transition-[border-color,box-shadow] hover:border-border-strong has-[input:focus-visible]:border-ring has-[input:focus-visible]:ring-3 has-[input:focus-visible]:ring-ring/20 data-disabled:opacity-50 data-invalid:border-destructive',
        sizes[size],
        className,
      )}
      {...props}
    >
      {({ segments }) =>
        segments.map((segment, i) => {
          if (segment.type === 'month')
            return (
              <MonthSegment
                key={segment.key}
                segment={segment}
                name={segment.value === null ? undefined : words.months[segment.value - 1]}
              />
            );
          if (segment.editable)
            return <DateInputSegment key={segment.key} segment={segment} className={editable} />;
          const between = words.between.get(`${segments[i - 1]?.type}>${segments[i + 1]?.type}`);
          return (
            // No padding of its own: the parts beside it already have a pixel each, for their highlight.
            <DateInputSegment key={segment.key} segment={segment} className="whitespace-pre text-subtle">
              {between ?? segment.text}
            </DateInputSegment>
          );
        })
      }
    </DateInputPart>
  );
}

export { DateInput };
