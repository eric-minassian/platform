/**
 * Picks a step: a declared `track()` event, or a view of a page the stage's
 * visitors saw. Funnels, retention and experiment goals pick with it; the
 * options come from the live manifest's events and the busiest pages.
 */
import { useAtomValue } from '@effect/atom-react';
import { type AnalyticsStep, SYSTEM_EVENTS } from '@ericminassian/platform-core';
import { Option } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { useMemo } from 'react';
import { breakdownAtom, eventsAtom } from '../../data/analytics.ts';
import { useLiveManifest } from '../../data/hooks.ts';
import { stepKey, stepOf } from '../../lib/analytics.ts';
import { useTime } from '../../lib/hooks.ts';
import type { TimeSearch } from '../../lib/time.ts';
import { cn } from '../../lib/utils.ts';
import { viewResolution } from '../../lib/view.ts';
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectGroupLabel,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '../ui/select.tsx';

export interface StepOptions {
  readonly events: readonly string[];
  readonly pages: readonly string[];
  /** Whether the reads behind them have answered (or failed). */
  readonly ready: boolean;
}

/** The steps a stage can pick from: its declared events (and the platform's), then its pages by views. */
export function useStepOptions(app: string, stage: string, time: TimeSearch): StepOptions {
  const manifest = useLiveManifest(app, stage);
  // The Trends tab's read, in its buckets: one request for both.
  const res = viewResolution(time, useTime().window.to);
  const seenResult = useAtomValue(eventsAtom({ app, stage, time, res }));
  const pagesResult = useAtomValue(breakdownAtom({ app, stage, time, by: 'page', f: undefined }));
  const seen = Option.getOrUndefined(AsyncResult.value(seenResult));
  const pages = Option.getOrUndefined(AsyncResult.value(pagesResult));
  const ready = !AsyncResult.isInitial(seenResult) && !AsyncResult.isInitial(pagesResult);
  return useMemo(() => {
    const declared = manifest?.analytics?.events ?? [];
    const recorded = seen?.events.filter((e) => e.declared).map((e) => e.name) ?? [];
    const events = [...new Set([...declared, ...recorded, ...SYSTEM_EVENTS])];
    return { events, pages: pages?.rows.map((r) => r.value) ?? [], ready };
  }, [manifest, seen, pages, ready]);
}

/** What the platform's own events (`$`) record, for their names' titles. */
const SYSTEM_EVENT_ABOUT: Record<string, string> = {
  $rage_click: 'Rage clicks: several clicks in one place in quick succession',
  $dead_click: 'Dead clicks: a click that changed nothing on the page',
};

/**
 * An event's name as the app tracks it, in mono like every identifier; the
 * platform's own (`$dead_click`) with the `$` muted and what they record as
 * the title.
 */
export function EventText({ name, className }: { name: string; className?: string }) {
  return (
    <span title={SYSTEM_EVENT_ABOUT[name]} className={cn('truncate font-mono text-[12.5px]', className)}>
      {name.startsWith('$') ? (
        <>
          <span className="text-subtle">$</span>
          {name.slice(1)}
        </>
      ) : (
        name
      )}
    </span>
  );
}

/** A step as the menu and its trigger show it: an event's name, or "Viewed" and a route. */
export function StepText({ step }: { step: AnalyticsStep }) {
  return step.kind === 'event' ? (
    <EventText name={step.name} />
  ) : (
    <span className="min-w-0 truncate">
      <span className="font-normal text-muted-foreground">Viewed</span>{' '}
      <span className="font-mono text-[12.5px]">{step.route}</span>
    </span>
  );
}

export function StepSelect({
  label,
  value,
  options,
  onChange,
  anyLabel,
  className,
}: {
  /** The select's accessible name. */
  label: string;
  value: AnalyticsStep | undefined;
  options: StepOptions;
  onChange: (step: AnalyticsStep | undefined) => void;
  /** Offers "nothing in particular" (`undefined`) under this name, e.g. "Any page view". */
  anyLabel?: string;
  className?: string;
}) {
  // With no step and no "any" choice, nothing is selected (null), so the placeholder shows.
  const current = value ? stepKey(value) : anyLabel ? '' : null;
  // A step from the URL that the range didn't see stays pickable.
  const events =
    value?.kind === 'event' && !options.events.includes(value.name)
      ? [value.name, ...options.events]
      : options.events;
  const pages =
    value?.kind === 'page' && !options.pages.includes(value.route)
      ? [value.route, ...options.pages]
      : options.pages;
  // Labels for typing to a step and for its name to assistive tech; the menu and the trigger draw `StepText`.
  const items = [
    ...(anyLabel ? [{ value: '', label: anyLabel }] : []),
    ...events.map((e) => ({ value: `event:${e}`, label: e })),
    ...pages.map((p) => ({ value: `page:${p}`, label: `Viewed ${p}` })),
  ];
  return (
    <Select items={items} value={current} onValueChange={(next) => next !== null && onChange(stepOf(next))}>
      <SelectTrigger size="sm" aria-label={label} className={className}>
        <SelectValue placeholder="Pick a step">
          {(state) => {
            const step = typeof state.value === 'string' ? stepOf(state.value) : undefined;
            return step ? <StepText step={step} /> : state.placeholder ? 'Pick a step' : state.label;
          }}
        </SelectValue>
      </SelectTrigger>
      <SelectContent>
        {anyLabel && <SelectItem value="">{anyLabel}</SelectItem>}
        {events.length > 0 && (
          <SelectGroup>
            <SelectGroupLabel>Events</SelectGroupLabel>
            {events.map((e) => (
              <SelectItem key={e} value={`event:${e}`} label={e}>
                <EventText name={e} />
              </SelectItem>
            ))}
          </SelectGroup>
        )}
        {pages.length > 0 && (
          <SelectGroup>
            <SelectGroupLabel>Page views</SelectGroupLabel>
            {pages.map((p) => (
              <SelectItem key={p} value={`page:${p}`} label={`Viewed ${p}`}>
                <StepText step={{ kind: 'page', route: p }} />
              </SelectItem>
            ))}
          </SelectGroup>
        )}
      </SelectContent>
    </Select>
  );
}
