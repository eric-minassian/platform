import {
  Calendar as CalendarPart,
  CalendarDay,
  CalendarGrid,
  CalendarHeading,
  CalendarNext,
  CalendarPrevious,
  CalendarWeekday,
  CalendarWeekdays,
  CalendarWeeks,
} from '@ui-sdk/react/calendar';
import { cn } from 'cn';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import type { ComponentProps } from 'react';

const step =
  'grid size-7 cursor-default place-items-center rounded-md text-muted-foreground outline-hidden hover:bg-accent hover:text-foreground active:bg-active focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring data-disabled:pointer-events-none data-disabled:opacity-40';

// A range reads as one band: its ends filled, the days between tinted, square where they meet.
const day = cn(
  'size-8 cursor-default rounded-md p-0 text-center text-[13px] tabular outline-hidden hover:bg-accent focus-visible:outline-2 focus-visible:outline-solid focus-visible:-outline-offset-2 focus-visible:outline-ring',
  'data-today:font-semibold data-outside:text-subtle data-disabled:pointer-events-none data-disabled:text-subtle data-disabled:opacity-50',
  'data-range-middle:rounded-none data-range-middle:bg-accent',
  'data-preview:not-data-range-start:not-data-range-end:rounded-none data-preview:not-data-range-start:not-data-range-end:bg-accent',
  'data-selected:not-data-range-middle:bg-foreground data-selected:not-data-range-middle:text-background',
  'data-range-start:bg-foreground data-range-start:text-background data-range-end:bg-foreground data-range-end:text-background',
  'data-range-start:not-data-range-end:rounded-r-none data-range-end:not-data-range-start:rounded-l-none',
);

/** One month to pick a date, or a range, from: Previous, the month, Next, and its days. */
function Calendar({
  className,
  ...props
}: Omit<ComponentProps<typeof CalendarPart>, 'className' | 'children'> & { className?: string }) {
  return (
    <CalendarPart fixedWeeks showOutsideDays className={cn('flex flex-col gap-2', className)} {...props}>
      <div className="flex items-center justify-between">
        <CalendarPrevious className={step}>
          <ChevronLeft aria-hidden className="size-4" />
        </CalendarPrevious>
        <CalendarHeading className="m-0 text-[13px] font-medium" />
        <CalendarNext className={step}>
          <ChevronRight aria-hidden className="size-4" />
        </CalendarNext>
      </div>
      <CalendarGrid className="w-full border-collapse">
        <CalendarWeekdays>
          {(index) => <CalendarWeekday index={index} className="h-7 text-xs font-normal text-subtle" />}
        </CalendarWeekdays>
        <CalendarWeeks>{(cell) => <CalendarDay value={cell.date} className={day} />}</CalendarWeeks>
      </CalendarGrid>
    </CalendarPart>
  );
}

export { Calendar };
