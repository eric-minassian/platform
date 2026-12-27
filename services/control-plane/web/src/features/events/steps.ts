/**
 * Steps: a declared `track()` event, or a view of a page the stage's visitors
 * saw. Funnels, retention and experiment goals pick one with `StepSelect`,
 * from the live manifest's events (and the platform's own) and the busiest
 * pages. Events read as the app tracks them, in code type, the platform's
 * own with the `$` muted and what they record as their title.
 */
import {
  type AnalyticsStep,
  type BreakdownResponse,
  type DeploymentRecord,
  type EventsResponse,
  SYSTEM_EVENTS,
} from '@ericminassian/platform-core';
import { Schema } from 'effect';
import type { Html } from 'effect/ui/html';
import { stepKey, stepOf } from '#domain/analytics';
import { SelectField, type SelectOption } from '../../ui/SelectField.ts';

export const StepOptions = Schema.Struct({
  events: Schema.Array(Schema.String),
  pages: Schema.Array(Schema.String),
});
export type StepOptions = typeof StepOptions.Type;

/** The steps a stage can pick from: its declared events (and the platform's), then its pages by views. */
export const stepOptionsOf = (
  live: DeploymentRecord | undefined,
  seen: EventsResponse | undefined,
  pages: BreakdownResponse | undefined,
): StepOptions => {
  const declared = live?.manifest?.analytics?.events ?? [];
  const recorded = seen?.events.filter((e) => e.declared).map((e) => e.name) ?? [];
  return {
    events: [...new Set([...declared, ...recorded, ...SYSTEM_EVENTS])],
    pages: pages?.rows.map((r) => r.value) ?? [],
  };
};

/** What the platform's own events (`$`) record, for their names' titles. */
export const SYSTEM_EVENT_ABOUT: Record<string, string> = {
  $rage_click: 'Rage clicks: several clicks in one place in quick succession',
  $dead_click: 'Dead clicks: a click that changed nothing on the page',
};

/** An event's name as the app tracks it, in code type; the platform's own with the `$` muted. */
export const EventText = <M>(h: Html.H<M>, name: string) =>
  h.span
    .class('mono event-text truncate')
    .attr('title', SYSTEM_EVENT_ABOUT[name])
    .children(name.startsWith('$') ? [h.span.class('t-secondary').children('$'), name.slice(1)] : name);

/** A step as a list and a funnel show it: an event's name, or "Viewed" and a route. */
export const StepText = <M>(h: Html.H<M>, step: AnalyticsStep) =>
  step.kind === 'event'
    ? EventText(h, step.name)
    : h.span
        .class('min-w-0 truncate')
        .children(
          h.span.class('t-secondary font-normal').children('Viewed'),
          ' ',
          h.span.class('mono event-text').children(step.route),
        );

/** The value of "nothing in particular" in a step select that offers it. */
const ANY = 'any';

/** A step select's options: "any" when offered, the events, then the page views. A step the range didn't see stays pickable. */
export const stepSelectOptions = (
  options: StepOptions,
  value: AnalyticsStep | undefined,
  anyLabel?: string,
): ReadonlyArray<SelectOption> => {
  const events =
    value?.kind === 'event' && !options.events.includes(value.name)
      ? [value.name, ...options.events]
      : options.events;
  const pages =
    value?.kind === 'page' && !options.pages.includes(value.route)
      ? [value.route, ...options.pages]
      : options.pages;
  return [
    ...(anyLabel === undefined ? [] : [{ value: ANY, label: anyLabel }]),
    ...events.map((e) => ({
      value: `event:${e}`,
      label: e,
      mono: true,
      group: 'Events',
      ...(SYSTEM_EVENT_ABOUT[e] === undefined ? {} : { title: SYSTEM_EVENT_ABOUT[e] }),
    })),
    ...pages.map((p) => ({
      value: `page:${p}`,
      label: `Viewed ${p}`,
      prefix: 'Viewed',
      mono: true,
      group: 'Page views',
    })),
  ];
};

/** Picks a step; with `anyLabel`, also "nothing in particular" (`undefined`), e.g. "Any page view". */
export const StepSelect = <M>(
  h: Html.H<M>,
  options: {
    readonly key: string;
    /** The select's accessible name. */
    readonly label: string;
    readonly value: AnalyticsStep | undefined;
    readonly options: StepOptions;
    readonly anyLabel?: string | undefined;
    /** What it says with nothing picked: `Pick a step`, unless it picks something else. */
    readonly placeholder?: string | undefined;
    /** Its dialog opens with focus here (`SelectField.first`). */
    readonly first?: boolean | undefined;
    readonly onPick: (step: AnalyticsStep | undefined) => M;
  },
) =>
  SelectField(h, {
    key: options.key,
    props: {
      label: options.label,
      options: stepSelectOptions(options.options, options.value, options.anyLabel),
      // With no step and no "any" choice, nothing is chosen, so the placeholder shows.
      value:
        options.value !== undefined ? stepKey(options.value) : options.anyLabel !== undefined ? ANY : null,
      placeholder: options.placeholder ?? 'Pick a step',
      size: 's',
      ...(options.first === undefined ? {} : { first: options.first }),
    },
    onEmit: {
      Picked: ({ value }) => {
        if (value === ANY) return options.onPick(undefined);
        const step = stepOf(value);
        return step === undefined ? undefined : options.onPick(step);
      },
    },
  });
