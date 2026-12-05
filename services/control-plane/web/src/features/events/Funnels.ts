/**
 * Funnels of events and page views: steps in order within one session (anyone)
 * or within a span of time by one signed-in user, each step's share of those
 * who did the first, how many dropped before it, and the median time it took.
 * The steps and the span live in the URL; without steps, the stage's first
 * funnel is read, and the answer names its steps.
 */
import { AnalyticsStep, type FunnelResponse, FunnelWithin } from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { fmtSpan, sourceNote, stepKey, stepLabel } from '#domain/analytics';
import { failureOf } from '#domain/errors';
import { fmtNum, fmtPct } from '#domain/format';
import { GetFunnel } from '../../queries/events.ts';
import { WindowArgs } from '../../queries/window.ts';
import { ErrorState } from '../../ui/ErrorState.ts';
import { Icon } from '../../ui/Icon.ts';
import { Button, EmptyState, IconButton, Panel, Skeleton } from '../../ui/parts.ts';
import { Segmented } from '../analytics/parts.ts';
import { StepOptions, StepSelect, StepText } from './steps.ts';

const WITHIN: ReadonlyArray<{ readonly value: FunnelWithin; readonly label: string }> = [
  { value: 'session', label: 'One session' },
  { value: '1h', label: '1 hour' },
  { value: '1d', label: '1 day' },
  { value: '7d', label: '7 days' },
  { value: '30d', label: '30 days' },
];

const MAX_STEPS = 8;

/** Two steps' places, while the stage's first funnel is read. */
const PENDING_STEPS: ReadonlyArray<AnalyticsStep> = [
  { kind: 'page', route: '/' },
  { kind: 'event', name: 'pending' },
];

/** A step not in the funnel yet, for "Add step": the app's own events first, then its pages. */
const nextStep = (steps: ReadonlyArray<AnalyticsStep>, options: StepOptions): AnalyticsStep | undefined => {
  const used = new Set(steps.map(stepKey));
  const candidates: AnalyticsStep[] = [
    ...options.events.filter((e) => !e.startsWith('$')).map((name) => ({ kind: 'event' as const, name })),
    ...options.pages.map((route) => ({ kind: 'page' as const, route })),
  ];
  return candidates.find((c) => !used.has(stepKey(c)));
};

/** Steps' keys, with the place of each repeat, so one step twice is two rows. */
const keyed = <A>(items: ReadonlyArray<A>, key: (a: A) => string) => {
  const seen = new Map<string, number>();
  return items.map((item) => {
    const base = key(item);
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    return { key: `${base}#${n}`, item };
  });
};

/** What the shares are of: known from the choice, not the answer, so the header doesn't change when it arrives. */
const conversionNote = (within: FunnelWithin) =>
  `Of ${within === 'session' ? 'sessions' : 'signed-in users'} that did the first step, the share that went on to each`;

const FunnelsMessage = UiSchema.TaggedEnum({
  PickedStep: { index: Schema.Finite, step: AnalyticsStep },
  ClickedRemoveStep: { index: Schema.Finite },
  ClickedAddStep: {},
  PickedWithin: { within: FunnelWithin },
});

export const FunnelsEvents = UiSchema.TaggedEnum({
  ChangedSteps: { steps: Schema.Array(AnalyticsStep) },
  PickedWithin: { within: FunnelWithin },
});

export const Funnels = Html.component({
  name: 'Funnels',
  props: Schema.Struct({
    app: AppName,
    stage: StageName,
    window: WindowArgs,
    steps: Schema.optional(Schema.Array(AnalyticsStep)),
    within: FunnelWithin,
    options: StepOptions,
  }),
  model: Schema.Null,
  message: FunnelsMessage,
  events: FunnelsEvents,
  queries: {
    funnel: {
      query: GetFunnel,
      // Without steps in the URL, the API makes the stage's first funnel and names its steps in the
      // answer: the read starts at once, not after the stage's events and pages are listed.
      args: ({ props }) =>
        props.steps !== undefined && props.steps.length < 2
          ? undefined
          : {
              app: props.app,
              stage: props.stage,
              window: props.window,
              within: props.within,
              ...(props.steps === undefined ? {} : { steps: props.steps }),
            },
    },
  },
}).make({
  init: () => null,
  update: ($, message) => {
    const answered = AsyncResult.isSuccess($.queries.funnel) ? $.queries.funnel.value : undefined;
    const steps = $.props.steps ?? answered?.steps.map((s) => s.step) ?? [];
    const set = (next: ReadonlyArray<AnalyticsStep>) => $.emit(FunnelsEvents.ChangedSteps({ steps: next }));
    return FunnelsMessage.match(message, {
      PickedStep: (msg) => set(steps.map((s, i) => (i === msg.index ? msg.step : s))),
      ClickedRemoveStep: (msg) => set(steps.filter((_, i) => i !== msg.index)),
      ClickedAddStep: () => {
        // Its button is off while the first funnel's steps are read.
        if ($.props.steps === undefined && answered === undefined) return $.model;
        const add = nextStep(steps, $.props.options);
        return add === undefined || steps.length >= MAX_STEPS ? $.model : set([...steps, add]);
      },
      PickedWithin: (msg) => $.emit(FunnelsEvents.PickedWithin({ within: msg.within })),
    });
  },
  view: (h) => {
    const { within, options } = h.props;
    const result = h.queries.funnel;
    const answered = AsyncResult.isSuccess(result) ? result.value : undefined;
    const failure = failureOf(result);
    const steps = h.props.steps ?? answered?.steps.map((s) => s.step);
    const readable = h.props.steps === undefined || h.props.steps.length >= 2;
    // The first funnel's steps hold their places until the answer names them; a failure names none.
    const pending = steps === undefined && failure === undefined;
    const shown = steps ?? [];
    const add = nextStep(shown, options);
    const canAdd = !pending && shown.length < MAX_STEPS && add !== undefined;
    return h.div.class('contents').children(
      h.section
        .class('panel')
        .attr('aria-label', 'Funnel steps')
        .children(
          h.ol
            .class(
              'funnel-steps',
              // The first funnel's steps never came: the list keeps the room their places took
              // (two steps, wrapped to two lines on a phone) while the card under it says why.
              steps === undefined && failure !== undefined && 'min-h-[58px] max-sm:min-h-[100px]',
            )
            .children(
              pending
                ? PENDING_STEPS.map((step, i) =>
                    h.li
                      .key(stepKey(step))
                      .class('flex items-center gap-2')
                      .attr('aria-busy', 'true')
                      .children(
                        i > 0
                          ? h.span.class('t-secondary inline-flex').children(Icon(h, 'arrow-right', 's'))
                          : null,
                        // A step at its narrowest: its picker's 9rem, with its number and Remove round it.
                        Skeleton(h, 'h-[34px] w-[203px]'),
                      ),
                  )
                : keyed(shown, stepKey).map(({ key, item: step }, i) =>
                    h.li
                      .key(key)
                      .class('flex min-w-0 items-center gap-2')
                      .children(
                        i > 0
                          ? h.span
                              .class('t-secondary inline-flex')
                              .attr('aria-hidden', 'true')
                              .children(Icon(h, 'arrow-right', 's'))
                          : null,
                        h.span.class('funnel-step').children(
                          h.span.class('t-small t-secondary tabular font-medium').children(String(i + 1)),
                          StepSelect(h, {
                            key: `step:${key}`,
                            label: `Step ${i + 1}`,
                            value: step,
                            options,
                            onPick: (next) =>
                              next === undefined
                                ? FunnelsMessage.ClickedRemoveStep({ index: i })
                                : FunnelsMessage.PickedStep({ index: i, step: next }),
                          }),
                          IconButton(h, { icon: 'close', label: `Remove step ${i + 1}`, size: 's' }).on(
                            'click',
                            FunnelsMessage.ClickedRemoveStep({ index: i }),
                          ),
                        ),
                      ),
                  ),
              h.li
                .key('add')
                .children(
                  Button(h, { size: 's', icon: 'add-plus', disabled: !canAdd })
                    .on('click', FunnelsMessage.ClickedAddStep())
                    .children('Step'),
                ),
            ),
          h.div.class('funnel-bar').children(
            h.span('In order, within'),
            Segmented(h, {
              label: 'Within',
              value: within,
              options: WITHIN,
              onPick: (w) => FunnelsMessage.PickedWithin({ within: w }),
            }),
            // Who it follows: a session needs no sign-in; a span of time follows one signed-in user. A
            // phrase of its own at the bar's end, so it wraps whole and the choice before it doesn't move.
            h.span
              .class('sm:ml-auto')
              .children(
                within === 'session'
                  ? 'Sessions, signed in or not'
                  : 'Signed-in users, from their first step',
              ),
          ),
        ),
      readable && (answered === undefined || answered.steps.length >= 2)
        ? Panel(h, {
            title: 'Conversion',
            description: conversionNote(within),
            dimmed: AsyncResult.isSuccess(result) && result.waiting,
            children: [
              answered !== undefined
                ? funnelSteps(h, answered)
                : failure !== undefined
                  ? ErrorState(h, {
                      key: 'error',
                      props: {
                        title: "Couldn't load the funnel",
                        inline: true,
                        height: funnelRoom((steps ?? PENDING_STEPS).length),
                        failure,
                      },
                    })
                  : funnelLoading(h, steps ?? PENDING_STEPS),
              answered?.sampled !== undefined && answered.sampled < 1
                ? h.p.class('t-small t-secondary mt-3').children(sourceNote(undefined, answered.sampled))
                : null,
            ],
          })
        : // Too few steps: taken off by hand, or none to start from (the stage declares no events).
          Panel(h, {
            label: 'Conversion',
            children: [
              EmptyState(h, {
                icon: 'filter',
                title: 'Pick at least two steps',
                children: ['A funnel follows people through events and page views, in order.'],
              }),
            ],
          }),
    );
  },
});

/** Each step's three lines: what it is with its share and count, its bar, and how many dropped before it and how long the rest took. */
const funnelSteps = <M>(h: Html.H<M>, funnel: FunnelResponse) => {
  const first = funnel.steps[0]?.count ?? 0;
  if (first === 0) return EmptyState(h, { icon: 'filter', title: 'Nobody did the first step in this range' });
  return h.ol
    .class('funnel')
    .attr('aria-label', 'Funnel')
    .children(
      keyed(funnel.steps, (s) => stepKey(s.step)).map(({ key, item: s }, i) => {
        const before = funnel.steps[i - 1];
        const dropped = before === undefined ? 0 : before.count - s.count;
        return h.li
          .key(key)
          .class('funnel-row')
          .children(
            h.span.class('t-small t-secondary tabular').children(String(i + 1)),
            h.span
              .class('flex h-5 min-w-0 items-center font-medium')
              .attr('title', stepLabel(s.step))
              .children(StepText(h, s.step)),
            h.span
              .class('flex h-5 items-baseline gap-2 whitespace-nowrap text-right tabular')
              .children(
                h.span.class('t-secondary').children(fmtNum(s.count)),
                h.span.class('w-12 font-semibold text-[var(--heading)]').children(fmtPct(s.conversion)),
              ),
            h.div
              .class('funnel-track')
              .attr('title', `${fmtNum(s.count)} of ${fmtNum(first)}`)
              .children(h.div.class('funnel-fill').style({ width: `${Math.max(0.5, s.conversion * 100)}%` })),
            h.span
              .class('funnel-note')
              .children(
                before === undefined
                  ? `${fmtNum(first)} ${funnel.unit === 'user' ? 'signed-in users' : 'sessions'} started here`
                  : `${dropped > 0 ? `${fmtNum(dropped)} dropped` : 'None dropped'}${s.medianMs !== null ? ` · median ${fmtSpan(s.medianMs)} from step ${i}` : ''}`,
              ),
          );
      }),
    );
};

/**
 * The room a funnel of `steps` takes, px (`.funnel-row`): each step's lines (20 + 8 + 24 + 6 + 16)
 * and, between steps, 12px either side of a hairline.
 */
const funnelRoom = (steps: number) => steps * 74 + Math.max(0, steps - 1) * 25;

/** The steps while they're counted: each in its lines, its bar a bar. */
const funnelLoading = <M>(h: Html.H<M>, steps: ReadonlyArray<AnalyticsStep>) =>
  h.div
    .class('funnel')
    .attr('aria-busy', 'true')
    .children(
      keyed(steps, stepKey).map(({ key }, i) =>
        h.div
          .key(key)
          .class('funnel-row')
          .children(
            h.span.class('t-small t-secondary tabular').children(String(i + 1)),
            h.span.class('flex h-5 items-center').children(Skeleton(h, 'h-3.5 w-40')),
            h.span.class('flex h-5 items-center').children(Skeleton(h, 'h-3.5 w-20')),
            Skeleton(h, 'funnel-track'),
            h.span.class('funnel-note').children(Skeleton(h, 'h-2.5 w-36')),
          ),
      ),
    );
