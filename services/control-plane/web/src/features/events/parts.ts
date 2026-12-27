/** What the events' list, an event's page and the switcher beside its name draw alike. */
import type { EventSummary } from '@ericminassian/platform-core';
import { fmtPct, plural } from '#domain/format';
import { resolutionOf } from '#domain/view';
import { stageOf, timeOf } from '../../links.ts';
import { windowArgs } from '../../queries/window.ts';
import type { AppRoute } from '../../routes.ts';

export type EventsRoute = Extract<AppRoute, { readonly _tag: 'Events' }>;

/** What the list, an event's page and the switcher ask of the events' counts: one answer between them. */
export const eventsArgs = (route: EventsRoute, refreshMs: number) => ({
  app: route.params.app,
  stage: stageOf(route),
  window: windowArgs(timeOf(route), refreshMs),
  res: resolutionOf(timeOf(route)),
});

/** `6.5K events · +6%`: how many, and against the period before. */
export const eventSub = ({ count, previous }: EventSummary): string => {
  const change = previous === 0 ? undefined : (count - previous) / previous;
  const said =
    change === undefined || Math.abs(change) < 0.005
      ? []
      : [`${change > 0 ? '+' : '−'}${fmtPct(Math.abs(change), 0)}`];
  return [plural(count, 'event'), ...said].join(' · ');
};

/** Where an event comes from, where that's more than the app's own `track()`. */
export const eventSource = (event: Pick<EventSummary, 'name' | 'declared'>): string | undefined =>
  event.name.startsWith('$')
    ? 'Captured automatically'
    : event.declared
      ? undefined
      : 'Not in plat.config.ts';

/** Lines without the prop, as the API's prop values name them. */
export const NONE = '(none)';

export const EVENTS_UNREAD = 'Couldn’t load the events';
