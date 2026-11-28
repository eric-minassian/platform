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
import type { TimeSearch } from '../../lib/time.ts';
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
}

/** The steps a stage can pick from: its declared events (and the platform's), then its pages by views. */
export function useStepOptions(app: string, stage: string, time: TimeSearch): StepOptions {
  const manifest = useLiveManifest(app, stage);
  const seen = Option.getOrUndefined(AsyncResult.value(useAtomValue(eventsAtom({ app, stage, time }))));
  const pages = Option.getOrUndefined(
    AsyncResult.value(useAtomValue(breakdownAtom({ app, stage, time, by: 'page', f: undefined }))),
  );
  return useMemo(() => {
    const declared = manifest?.analytics?.events ?? [];
    const recorded = seen?.events.filter((e) => e.declared).map((e) => e.name) ?? [];
    const events = [...new Set([...declared, ...recorded, ...SYSTEM_EVENTS])];
    return { events, pages: pages?.rows.map((r) => r.value) ?? [] };
  }, [manifest, seen, pages]);
}

const EVENT_LABELS: Record<string, string> = { $rage_click: 'Rage click', $dead_click: 'Dead click' };

export const eventLabel = (name: string): string => EVENT_LABELS[name] ?? name;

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
  const current = value ? stepKey(value) : '';
  // A step from the URL that the range didn't see stays pickable.
  const events =
    value?.kind === 'event' && !options.events.includes(value.name)
      ? [value.name, ...options.events]
      : options.events;
  const pages =
    value?.kind === 'page' && !options.pages.includes(value.route)
      ? [value.route, ...options.pages]
      : options.pages;
  const items = [
    ...(anyLabel ? [{ value: '', label: anyLabel }] : []),
    ...events.map((e) => ({ value: `event:${e}`, label: eventLabel(e) })),
    ...pages.map((p) => ({ value: `page:${p}`, label: `Viewed ${p}` })),
  ];
  return (
    <Select items={items} value={current} onValueChange={(next) => next !== null && onChange(stepOf(next))}>
      <SelectTrigger size="sm" aria-label={label} className={className}>
        <SelectValue placeholder="Pick a step" />
      </SelectTrigger>
      <SelectContent>
        {anyLabel && <SelectItem value="">{anyLabel}</SelectItem>}
        {events.length > 0 && (
          <SelectGroup>
            <SelectGroupLabel>Events</SelectGroupLabel>
            {events.map((e) => (
              <SelectItem key={e} value={`event:${e}`}>
                <span className="font-mono text-[12.5px]">{eventLabel(e)}</span>
              </SelectItem>
            ))}
          </SelectGroup>
        )}
        {pages.length > 0 && (
          <SelectGroup>
            <SelectGroupLabel>Page views</SelectGroupLabel>
            {pages.map((p) => (
              <SelectItem key={p} value={`page:${p}`}>
                <span className="text-muted-foreground">Viewed</span>
                <span className="font-mono text-[12.5px]">{p}</span>
              </SelectItem>
            ))}
          </SelectGroup>
        )}
      </SelectContent>
    </Select>
  );
}
