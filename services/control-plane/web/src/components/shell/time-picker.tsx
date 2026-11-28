/**
 * The page's time window: presets, a custom range, UTC display, zoom out,
 * and how often a moving window refreshes.
 */
import { Listbox, ListboxItem, ListboxItemIndicator } from '@ui-sdk/react/listbox';
import { Check, ChevronDown, Clock, RefreshCw, X, ZoomOut } from 'lucide-react';
import { useState } from 'react';
import { useActivity } from '../../lib/activity.ts';
import { useTime } from '../../lib/hooks.ts';
import { REFRESH_INTERVALS, usePrefs } from '../../lib/prefs.tsx';
import {
  type AtLeast,
  DEFAULT_RANGE,
  describeTime,
  RANGE_PRESETS,
  rangeLabel,
  rangeMs,
  rangeShort,
  type TimeSearch,
  timeFormat,
  zoomOut,
} from '../../lib/time.ts';
import { cn } from '../../lib/utils.ts';
import { Button } from '../ui/button.tsx';
import { Calendar } from '../ui/calendar.tsx';
import { DateInput } from '../ui/date-input.tsx';
import { Field, FieldLabel } from '../ui/field.tsx';
import { Label } from '../ui/label.tsx';
import {
  Menu,
  MenuContent,
  MenuGroup,
  MenuGroupLabel,
  MenuRadioGroup,
  MenuRadioItem,
  MenuTrigger,
} from '../ui/menu.tsx';
import { Popover, PopoverContent, PopoverTrigger } from '../ui/popover.tsx';
import { listItem } from '../ui/surface.ts';
import { Switch } from '../ui/switch.tsx';
import { Tip } from '../ui/tooltip.tsx';

/** A DateInput value (`2026-11-28T14:30`) for an instant, in local time or UTC. */
function toInput(ms: number, utc: boolean): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  const [y, mo, da, h, mi] = utc
    ? [d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate(), d.getUTCHours(), d.getUTCMinutes()]
    : [d.getFullYear(), d.getMonth() + 1, d.getDate(), d.getHours(), d.getMinutes()];
  return `${y}-${pad(mo)}-${pad(da)}T${pad(h)}:${pad(mi)}`;
}

function fromInput(value: string, utc: boolean): number {
  return Date.parse(utc ? `${value}:00Z` : value);
}

/** The window in a few characters, for a phone's top bar: `24h`, or the absolute window's times or days. */
function shortTime(search: TimeSearch, utc: boolean): string {
  if (search.from === undefined || search.to === undefined) return rangeShort(search.range ?? DEFAULT_RANGE);
  const sameDay = toInput(search.from, utc).slice(0, 10) === toInput(search.to, utc).slice(0, 10);
  const format = timeFormat(
    utc,
    sameDay ? { hour: '2-digit', minute: '2-digit' } : { month: 'short', day: 'numeric' },
  );
  return `${format(search.from)}–${format(search.to)}`;
}

/**
 * `atLeast`: the view reads at least this span (Retention's cohorts). The menu
 * then offers only spans that long, says why, and while the chosen window is
 * shorter, shows the span the view reads as the one picked.
 */
export function TimePicker({ atLeast }: { atLeast?: AtLeast }) {
  const time = useTime();
  const { utc, set: setPrefs } = usePrefs();
  const [open, setOpen] = useState(false);
  const absolute = time.search.from !== undefined;
  const leastMs = atLeast ? (rangeMs(atLeast.range) ?? 0) : 0;
  const widened = atLeast && time.window.to - time.window.from < leastMs ? atLeast : undefined;
  const presets = atLeast
    ? atLeast.presets.map((value) => ({ value, label: rangeLabel(value) }))
    : RANGE_PRESETS;
  const current = widened ? widened.range : (time.search.range ?? (absolute ? null : DEFAULT_RANGE));
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const customFrom = fromInput(from, utc);
  const customTo = fromInput(to, utc);
  const customValid = Number.isFinite(customFrom) && Number.isFinite(customTo) && customFrom < customTo;
  // Read when the popup opens: the calendar marks today and stops there.
  const [today, setToday] = useState('');
  const days: [string, string] | null =
    from && to && from.slice(0, 10) <= to.slice(0, 10) ? [from.slice(0, 10), to.slice(0, 10)] : null;
  const described = widened ? rangeLabel(widened.range) : describeTime(time.search, utc);

  /** Days picked on the calendar run from the first's midnight to the end of the last, or now. */
  const pickDays = (value: unknown) => {
    if (!Array.isArray(value) || value.length !== 2) return;
    const [start, end] = value as [string, string];
    const now = toInput(Date.now(), utc);
    setFrom(`${start}T00:00`);
    setTo(`${end}T23:59` < now ? `${end}T23:59` : now);
  };

  return (
    <div className="flex items-center gap-1.5">
      {absolute && (
        <>
          <Tip label="Zoom out">
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label="Zoom out"
              onClick={() => time.set(zoomOut(time.window))}
            >
              <ZoomOut />
            </Button>
          </Tip>
          <Tip label="Back to the last 24 hours">
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label="Back to the last 24 hours"
              onClick={() => time.set({ range: DEFAULT_RANGE })}
            >
              <X />
            </Button>
          </Tip>
        </>
      )}
      <Popover
        open={open}
        onOpenChange={(next) => {
          if (next) {
            // The custom range starts from what the view shows: the span it reads, when that's longer.
            setFrom(toInput(widened ? time.window.to - leastMs : time.window.from, utc));
            setTo(toInput(time.window.to, utc));
            setToday(toInput(Date.now(), utc).slice(0, 10));
          }
          setOpen(next);
        }}
      >
        <PopoverTrigger
          aria-label={`Time range: ${described}`}
          className={cn(
            'inline-flex h-7 cursor-default items-center gap-2 rounded-md border border-border-strong bg-background px-2.5 text-[13px] whitespace-nowrap outline-hidden hover:bg-accent focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-ring data-open:bg-accent',
          )}
        >
          <Clock className="size-3.5 shrink-0 text-muted-foreground" />
          <span className="tabular sm:hidden">
            {widened ? rangeShort(widened.range) : shortTime(time.search, utc)}
          </span>
          <span className="tabular max-sm:hidden">{described}</span>
          <ChevronDown className="size-3.5 shrink-0 text-subtle" />
        </PopoverTrigger>
        <PopoverContent align="end" className="w-72 p-0 sm:w-auto">
          <div className="flex flex-col sm:flex-row">
            <div className="flex flex-col p-1.5 sm:w-52">
              {atLeast && (
                <p id="time-range-reason" className="px-2 pt-1 pb-2 text-xs text-muted-foreground">
                  {atLeast.reason}
                </p>
              )}
              <Listbox
                aria-label="Time range"
                {...(atLeast ? { 'aria-describedby': 'time-range-reason' } : {})}
                activation="manual"
                value={current}
                onValueChange={(next) => {
                  if (typeof next === 'string') {
                    time.set({ range: next });
                    setOpen(false);
                  }
                }}
                className="flex flex-col outline-hidden"
              >
                {presets.map((p) => (
                  <ListboxItem key={p.value} value={p.value} label={p.label} className={cn(listItem, 'pl-8')}>
                    <ListboxItemIndicator className="absolute left-2 flex items-center">
                      <Check aria-hidden className="size-3.5 text-foreground" />
                    </ListboxItemIndicator>
                    <span className="text-foreground">{p.label}</span>
                    <span className="ml-auto font-mono text-xs text-subtle">{rangeShort(p.value)}</span>
                  </ListboxItem>
                ))}
              </Listbox>
            </div>
            <form
              className="flex flex-col gap-3 border-t p-3 sm:w-[17.5rem] sm:border-t-0 sm:border-l"
              onSubmit={(e) => {
                e.preventDefault();
                if (!customValid) return;
                time.zoom(customFrom, customTo);
                setOpen(false);
              }}
            >
              <p className="text-xs font-medium text-subtle">Custom range{utc ? ' (UTC)' : ''}</p>
              {/* Typing the dates is enough on a phone, where a month of days won't fit beside the presets. */}
              <Calendar
                mode="range"
                className="max-sm:hidden"
                value={days}
                onValueChange={pickDays}
                today={today}
                max={today}
              />
              <Field>
                <FieldLabel className="text-xs text-muted-foreground">From</FieldLabel>
                <DateInput
                  size="sm"
                  granularity="minute"
                  hourCycle={24}
                  value={from || null}
                  onValueChange={(v) => setFrom(v ?? '')}
                />
              </Field>
              <Field>
                <FieldLabel className="text-xs text-muted-foreground">To</FieldLabel>
                <DateInput
                  size="sm"
                  granularity="minute"
                  hourCycle={24}
                  value={to || null}
                  onValueChange={(v) => setTo(v ?? '')}
                />
              </Field>
              <Button type="submit" size="sm" disabled={!customValid}>
                Apply range
              </Button>
            </form>
          </div>
          <div className="flex items-center justify-between border-t px-3 py-2.5">
            <Label htmlFor="time-utc" className="font-normal">
              Show times in UTC
            </Label>
            <Switch
              id="time-utc"
              size="sm"
              checked={utc}
              onCheckedChange={(checked) => {
                // The typed range keeps its instants; only how they read changes.
                if (Number.isFinite(customFrom)) setFrom(toInput(customFrom, checked));
                if (Number.isFinite(customTo)) setTo(toInput(customTo, checked));
                setToday(toInput(Date.now(), checked).slice(0, 10));
                setPrefs({ utc: checked });
              }}
            />
          </div>
        </PopoverContent>
      </Popover>
      <RefreshControl live={!absolute} />
    </div>
  );
}

function RefreshControl({ live }: { live: boolean }) {
  const { refreshMs, set, refreshNow } = usePrefs();
  const label = REFRESH_INTERVALS.find((r) => r.value === refreshMs)?.label ?? 'Off';
  return (
    <div className="flex items-center">
      <Tip label="Refresh now">
        <Button
          variant="outline"
          size="icon-sm"
          className="rounded-r-none"
          aria-label="Refresh now"
          onClick={refreshNow}
        >
          <RefreshIcon />
        </Button>
      </Tip>
      <Menu>
        <MenuTrigger
          aria-label="Auto-refresh interval"
          className="-ml-px inline-flex h-7 cursor-default items-center gap-1 rounded-r-md border border-border-strong bg-background px-2 text-[13px] tabular outline-hidden hover:bg-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring focus-visible:outline-solid active:bg-active data-open:bg-accent"
        >
          <span className={cn(!live && 'text-muted-foreground')}>{live ? label : 'Paused'}</span>
          <ChevronDown className="size-3.5 text-subtle" />
        </MenuTrigger>
        <MenuContent align="end" className="w-52">
          <MenuGroup>
            <MenuGroupLabel>Auto-refresh</MenuGroupLabel>
            {!live && (
              <p className="px-2 pb-1.5 text-xs text-muted-foreground">A fixed window doesn't change.</p>
            )}
            <MenuRadioGroup value={String(refreshMs)} onValueChange={(v) => set({ refreshMs: Number(v) })}>
              {REFRESH_INTERVALS.map((r) => (
                <MenuRadioItem key={r.value} value={String(r.value)}>
                  {r.label === 'Off' ? 'Off' : `Every ${r.label}`}
                </MenuRadioItem>
              ))}
            </MenuRadioGroup>
          </MenuGroup>
        </MenuContent>
      </Menu>
    </div>
  );
}

/**
 * Turns while reads are in flight. A turn, once started, finishes: short reads
 * every few seconds would otherwise make it twitch.
 */
function RefreshIcon() {
  const { loading } = useActivity();
  const [turning, setTurning] = useState(false);
  if (loading > 0 && !turning) setTurning(true);
  return (
    <RefreshCw
      aria-hidden
      className={cn('size-3.5', turning && 'animate-spin motion-reduce:animate-none')}
      onAnimationIteration={() => {
        if (loading === 0) setTurning(false);
      }}
    />
  );
}
