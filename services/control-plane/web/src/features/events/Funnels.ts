/**
 * Funnels of events and page views: steps in order within one session (anyone) or within a span of
 * time by one signed-in user. Each step is a column as tall as the share that reached it, under the
 * outline of the step before; the table says the same in numbers, with the median time each took. The
 * steps and the span live in the URL; without steps, the stage's first funnel is read, and the answer
 * names its steps.
 */
import { AnalyticsStep, type FunnelResponse, FunnelWithin } from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { sourceNote, stepKey, stepLabel, stepOf } from '#domain/analytics';
import { failureOf } from '#domain/errors';
import { fmtCount, fmtNum, fmtPct, fmtSpanPadded } from '#domain/format';
import { GetFunnel } from '../../queries/events.ts';
import { WindowArgs } from '../../queries/window.ts';
import { ErrorState } from '../../ui/ErrorState.ts';
import { Segments } from '../../ui/Filters.ts';
import { heldBoxes, HoldsBoxes } from '../../ui/held.ts';
import { Icon } from '../../ui/Icon.ts';
import { MenuButton } from '../../ui/MenuButton.ts';
import { EmptyState, IconButton, Section, Skeleton, SkeletonText } from '../../ui/parts.ts';
import { Card } from '../overview/Card.ts';
import { StepOptions, StepSelect, stepSelectOptions, StepText } from './steps.ts';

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

/** Who a funnel follows: a session needs no sign-in; a span of time follows one signed-in user. */
const WHO: Record<FunnelResponse['unit'], readonly [one: string, many: string]> = {
  session: ['session', 'sessions'],
  user: ['signed-in user', 'signed-in users'],
};

const FunnelsMessage = UiSchema.TaggedEnum({
  PickedStep: { index: Schema.Finite, step: AnalyticsStep },
  ClickedRemoveStep: { index: Schema.Finite },
  PickedNextStep: { step: AnalyticsStep },
  PickedWithin: { within: FunnelWithin },
});
type H = Html.H<typeof FunnelsMessage.Type>;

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
    /** The range, as the page's picker says it. */
    range: Schema.String,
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
      PickedNextStep: (msg) => (steps.length >= MAX_STEPS ? $.model : set([...steps, msg.step])),
      PickedWithin: (msg) => $.emit(FunnelsEvents.PickedWithin({ within: msg.within })),
    });
  },
  view: (h) => {
    const { app, stage, within, options, range } = h.props;
    const result = h.queries.funnel;
    const answered = AsyncResult.isSuccess(result) ? result.value : undefined;
    const failure = failureOf(result);
    const steps = h.props.steps ?? answered?.steps.map((s) => s.step);
    // The first funnel's steps hold their places until the answer names them; a failure names none.
    const pending = steps === undefined && failure === undefined;
    const shown = steps ?? [];
    // The steps it was drawn with last, by their places in the builder: "Add step" is after them.
    const held = `funnel-steps:${app}/${stage}`;
    const had = pending ? heldBoxes(held)?.slice(0, -1) : undefined;
    const places =
      had === undefined
        ? PENDING_STEPS
        : had.map((_, i): AnalyticsStep => ({ kind: 'event', name: String(i) }));
    const readable = pending || failure !== undefined || shown.length >= 2;
    const drawn = readable && answered !== undefined && answered.steps.length >= 2 ? answered : undefined;
    const started = drawn?.steps[0]?.count ?? 0;
    const finished = drawn?.steps.at(-1);
    const who = WHO[within === 'session' ? 'session' : 'user'];
    return h.div.class('ev-funnel').children(
      h.div.class('ev-build').children(
        h.ol
          .class('ev-steps')
          .onMount(HoldsBoxes({ key: held, reading: pending }))
          .attr('aria-label', 'Funnel steps')
          .children(
            pending
              ? places.map((step, i) =>
                  h.li
                    .key(stepKey(step))
                    .class('ev-step-place')
                    .style({ width: had === undefined ? undefined : `${had[i]![0]}px` })
                    .attr('aria-busy', 'true')
                    .children(i > 0 ? Icon(h, 'arrow-right', 's') : null, Skeleton(h, 'ev-step-held')),
                )
              : keyed(shown, stepKey).map(({ key, item: step }, i) =>
                  h.li
                    .key(key)
                    .class('ev-step-place')
                    .children(
                      i > 0 ? Icon(h, 'arrow-right', 's') : null,
                      h.span.class('ev-step').children(
                        stepNumber(h, i),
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
                        // Two are the fewest a funnel has.
                        shown.length > 2
                          ? IconButton(h, { icon: 'x', label: `Remove step ${i + 1}`, size: 's' }).on(
                              'click',
                              FunnelsMessage.ClickedRemoveStep({ index: i }),
                            )
                          : null,
                      ),
                    ),
                ),
            pending
              ? h.li.key('adds').attr('aria-hidden', 'true').children(Skeleton(h, 'my-2 h-3 w-[115px]'))
              : shown.length >= MAX_STEPS
                ? null
                : h.li.key('add').children(
                    MenuButton(h, {
                      key: 'add-step',
                      props: {
                        look: 'link',
                        icon: 'plus',
                        text: 'Add step',
                        size: 's',
                        align: 'start',
                        entries: stepSelectOptions(options, undefined).map(({ value, label, group }) => ({
                          value,
                          label,
                          ...(group === undefined ? {} : { group }),
                        })),
                      },
                      onEmit: {
                        Picked: ({ value }) => {
                          const step = stepOf(value);
                          return step === undefined ? undefined : FunnelsMessage.PickedNextStep({ step });
                        },
                      },
                    }),
                  ),
          ),
        h.div.class('ev-within').children(
          h.span.class('t-secondary').children('Completed within'),
          Segments(h, {
            label: 'Completed within',
            value: within,
            choices: WITHIN,
            onPick: (picked) => FunnelsMessage.PickedWithin({ within: picked }),
          }),
          h.span.class('t-small t-secondary').children(`Counts ${who[1]}`),
        ),
      ),
      !readable || (answered !== undefined && drawn === undefined)
        ? // None to start from (the stage tracks no events of its own), or too few in the address.
          h.div
            .key('few')
            .class('panel')
            .children(
              EmptyState(h, {
                icon: 'list-filter',
                title: 'Pick at least two steps',
                children: ['A funnel follows people through events and page views, in order.'],
              }),
            )
        : h.div
            .key('funnel')
            .class('ev-funnel-read kept')
            .attr('data-dimmed', drawn !== undefined && result.waiting ? '' : undefined)
            .children(
              Card(h, {
                part: 'funnel',
                title:
                  drawn === undefined || finished === undefined
                    ? 'Conversion'
                    : started === 0
                      ? 'None started'
                      : `${fmtPct(finished.conversion)} convert`,
                note:
                  drawn === undefined || finished === undefined || started === 0
                    ? range
                    : [
                        range,
                        `${fmtCount(started)} started`,
                        `${fmtCount(finished.count)} finished`,
                        ...(drawn.sampled !== undefined && drawn.sampled < 1
                          ? [sourceNote(undefined, drawn.sampled)]
                          : []),
                      ].join(' · '),
                children: [
                  drawn !== undefined
                    ? started === 0
                      ? EmptyState(h, {
                          icon: 'list-filter',
                          title: 'Nobody did the first step in this range',
                        }).key('nobody')
                      : columns(h, drawn).key('columns')
                    : failure !== undefined
                      ? ErrorState(h, {
                          key: 'error',
                          props: { title: 'Couldn’t load the funnel', inline: true, height: 234, failure },
                        })
                      : columnsLoading(h, steps ?? places, steps !== undefined).key('reading'),
                ],
              }),
              failure !== undefined && drawn === undefined
                ? null
                : started === 0 && drawn !== undefined
                  ? null
                  : Section(h, {
                      title: 'Steps',
                      children: [
                        stepsTable(h, drawn, steps ?? places, steps !== undefined, who[1]).key(
                          `${app}/${stage}`,
                        ),
                      ],
                    }),
            ),
    );
  },
});

const stepNumber = (h: H, index: number) =>
  h.span
    .class('ev-step-n')
    .attr('aria-hidden', 'true')
    .children(String(index + 1));

/** The share of the step before that went on, for a step after the first. */
const ofPrevious = (funnel: FunnelResponse, i: number): number | undefined => {
  const before = funnel.steps[i - 1];
  return before === undefined || before.count === 0 ? undefined : funnel.steps[i]!.count / before.count;
};

/** A step a column: how many reached it, the bar they make of those who started, and how many didn't. */
const columns = (h: H, funnel: FunnelResponse) =>
  h.ol
    .class('ev-columns')
    .attr('aria-label', 'Funnel')
    .style({ '--steps': String(funnel.steps.length) })
    .children(
      keyed(funnel.steps, (s) => stepKey(s.step)).map(({ key, item: s }, i) => {
        const before = funnel.steps[i - 1];
        const share = ofPrevious(funnel, i);
        const dropped = before === undefined ? 0 : before.count - s.count;
        return h.li
          .key(key)
          .class('ev-column')
          .children(
            h.span
              .class('ev-column-name')
              .attr('title', stepLabel(s.step))
              .children(stepNumber(h, i), StepText(h, s.step)),
            h.span
              .class('ev-column-count')
              .children(
                h.b
                  .attr('title', fmtCount(s.count))
                  .children(s.count < 10_000 ? fmtCount(s.count) : fmtNum(s.count)),
                h.span.children(
                  before === undefined
                    ? WHO[funnel.unit][s.count === 1 ? 0 : 1]
                    : share === undefined
                      ? ''
                      : `${fmtPct(share)} of step ${i}`,
                ),
              ),
            h.div
              .class('ev-column-bar')
              .attr('aria-hidden', 'true')
              .children(
                before === undefined
                  ? null
                  : h.span.class('ev-column-drop').style({
                      bottom: `${s.conversion * 100}%`,
                      height: `${Math.max(0, before.conversion - s.conversion) * 100}%`,
                    }),
                h.span.class('ev-column-fill').style({ height: `${s.conversion * 100}%` }),
              ),
            h.span
              .class('ev-column-note')
              .children(
                before === undefined
                  ? 'Starting step'
                  : dropped > 0
                    ? `${fmtCount(dropped)} dropped`
                    : 'None dropped',
              ),
          );
      }),
    );

/** The columns while they're counted: named, where the steps are known. */
const columnsLoading = (h: H, steps: ReadonlyArray<AnalyticsStep>, named: boolean) =>
  h.ol
    .class('ev-columns')
    .attr('aria-busy', 'true')
    .style({ '--steps': String(steps.length) })
    .children(
      keyed(steps, stepKey).map(({ key, item }, i) =>
        h.li
          .key(key)
          .class('ev-column')
          .children(
            h.span
              .class('ev-column-name')
              .children(stepNumber(h, i), named ? StepText(h, item) : SkeletonText(h, 'item.opened')),
            h.span.class('ev-column-count').children(h.b.children(SkeletonText(h, '1,263'))),
            h.div
              .class('ev-column-bar')
              .children(Skeleton(h, 'ev-column-fill').style({ height: `${Math.max(20, 100 - i * 30)}%` })),
            h.span.class('ev-column-note').children(SkeletonText(h, 'Starting step')),
          ),
      ),
    );

const STEP_HEADS = ['Of previous step', 'Of step 1', 'Median time to convert'] as const;

const stepsTable = (
  h: H,
  funnel: FunnelResponse | undefined,
  steps: ReadonlyArray<AnalyticsStep>,
  named: boolean,
  unit: string,
) =>
  h.div.class('table-frame').children(
    h.table
      .class('tbl ev-steps-table')
      .attrs({ 'aria-label': 'Steps', 'aria-busy': funnel === undefined ? 'true' : undefined })
      .children(
        h.thead.children(
          h.tr.children(
            h.th.attr('scope', 'col').children('Step'),
            h.th
              .attrs({ scope: 'col', 'data-numeric': '' })
              .children(`${unit[0]!.toUpperCase()}${unit.slice(1)}`),
            STEP_HEADS.map((head) =>
              h.th.key(head).attrs({ scope: 'col', 'data-numeric': '' }).children(head),
            ),
          ),
        ),
        h.tbody.children(
          keyed(funnel?.steps.map((s) => s.step) ?? steps, stepKey).map(({ key, item }, i) => {
            const row = funnel?.steps[i];
            const share = funnel === undefined ? undefined : ofPrevious(funnel, i);
            const cell = (text: string, held: string) =>
              h.td.attr('data-numeric', '').children(row === undefined ? SkeletonText(h, held) : text);
            return h.tr
              .key(key)
              .children(
                h.td.children(
                  h.span
                    .class('ev-column-name')
                    .children(
                      stepNumber(h, i),
                      named || funnel !== undefined ? StepText(h, item) : SkeletonText(h, 'item.opened'),
                    ),
                ),
                cell(row === undefined ? '' : fmtCount(row.count), '1,263'),
                cell(i === 0 || share === undefined ? '—' : fmtPct(share), '59%'),
                cell(row === undefined ? '' : i === 0 ? '100%' : fmtPct(row.conversion), '59%'),
                cell(row?.medianMs == null ? '—' : fmtSpanPadded(row.medianMs), '1m 42s'),
              );
          }),
        ),
      ),
  );
