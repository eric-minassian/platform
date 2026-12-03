/**
 * A flag's experiments: the running one (or the one the URL names) with each
 * variant's results against the control, its 95% intervals drawn on one
 * scale so they compare by eye; stopping it by shipping a variant or turning
 * the flag off; starting one when none runs; and the past ones, each opening
 * its results. A running experiment's results come with the list and are read
 * again while it runs; a past one's are read when it's opened.
 */
import {
  type Experiment,
  type ExperimentResults,
  FlagSummary,
  type ListedExperiment,
  type VariantResult,
} from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { ToastProvider } from 'effect/ui/kit';
import { stepLabel } from '#domain/analytics';
import { failureMessage, failureOf } from '#domain/errors';
import { fmtNum, fmtPct, relTime } from '#domain/format';
import { linearAxis, tickLabel } from '../../charts/axis.ts';
import { GetExperiment, ListExperiments } from '../../queries/flags.ts';
import { ConfirmDialog } from '../../ui/Confirm.ts';
import { Badge, Button, EmptyState, Panel, Skeleton, StatusChip } from '../../ui/parts.ts';
import { StopExperiment } from './commands.ts';
import { variantColor, variantsOf } from './parts.ts';
import { StartExperimentDialog } from './StartExperiment.ts';

const EXPERIMENTS_NOTE =
  'Split users and sessions between variants and measure which one reaches a goal more often.';

const TimeSearchSchema = Schema.Struct({
  range: Schema.optional(Schema.String),
  from: Schema.optional(Schema.Finite),
  to: Schema.optional(Schema.Finite),
});

/** The variant to ship once an experiment is decided: the best of those sure to beat the control. */
const winnerOf = (results: ExperimentResults | undefined): string | undefined => {
  if (results === undefined || !results.decided) return undefined;
  const sure = results.variants.filter((v) => (v.chanceToBeatControl ?? 0) > 0.95);
  return sure.toSorted((a, b) => b.rate - a.rate)[0]?.variant;
};

/** A running one's results came with the list. */
const listedResults = (x: ListedExperiment): ExperimentResults | undefined =>
  x.results === undefined ? undefined : { experiment: x, ...x.results };

const ExperimentsMessage = UiSchema.TaggedEnum({
  ClickedStart: {},
  ClosedStart: {},
  StartedExperiment: { id: Schema.String },
  ClickedStop: {},
  PickedShip: { ship: Schema.String },
  ClickedConfirmStop: {},
  RequestedCloseStop: {},
  Stopped: { text: Schema.String },
  FailedStop: { reason: Schema.String },
  ClickedPast: { id: Schema.String },
});
type ExperimentsMessage = typeof ExperimentsMessage.Type;

export const ExperimentsEvents = UiSchema.TaggedEnum({
  /** The experiment whose results to show (the URL's `experiment`). */
  Selected: { id: Schema.String },
});

export const Experiments = Html.component({
  name: 'FlagExperiments',
  props: Schema.Struct({
    app: AppName,
    stage: StageName,
    flag: FlagSummary,
    /** The URL's experiment; without one, the running one. */
    experiment: Schema.optional(Schema.String),
    time: TimeSearchSchema,
  }),
  model: Schema.Struct({
    starting: Schema.Boolean,
    /** Stopping: the variant to ship to everyone, or `''` to turn the flag off. */
    stop: Schema.NullOr(Schema.Struct({ ship: Schema.String })),
    stopping: Schema.Boolean,
    error: Schema.NullOr(Schema.String),
  }),
  message: ExperimentsMessage,
  events: ExperimentsEvents,
  restore: (model) => ({ ...model, starting: false, stop: null, stopping: false, error: null }),
  queries: {
    experiments: { query: ListExperiments, args: ({ props }) => ({ app: props.app, stage: props.stage }) },
    results: {
      query: GetExperiment,
      args: ({ props, queries }) => {
        const shown = shownOf(props, queries.experiments);
        // A running one's results came with the list: no read of their own.
        return shown === undefined || shown.results !== undefined
          ? undefined
          : { app: props.app, stage: props.stage, id: shown.id };
      },
    },
  },
}).make({
  init: () => ({ starting: false, stop: null, stopping: false, error: null }),
  update: ($, message) => {
    const { app, stage } = $.props;
    const shown = shownOf($.props, $.queries.experiments);
    const m = $.model;
    return ExperimentsMessage.match(message, {
      ClickedStart: () => $.evolve({ starting: true }),
      ClosedStart: () => $.evolve({ starting: false }),
      StartedExperiment: (msg) =>
        $.evolve({ starting: false }).emit(ExperimentsEvents.Selected({ id: msg.id })),
      ClickedStop: () => {
        if (shown === undefined) return $.model;
        const results =
          listedResults(shown) ??
          (AsyncResult.isSuccess($.queries.results) ? $.queries.results.value : undefined);
        // Decided: stopping ships the winner unless told otherwise.
        return $.evolve({ stop: { ship: winnerOf(results) ?? '' }, error: null });
      },
      PickedShip: (msg) => $.evolve({ stop: { ship: msg.ship } }),
      RequestedCloseStop: () => (m.stopping ? $.model : $.evolve({ stop: null, error: null })),
      ClickedConfirmStop: () => {
        if (shown === undefined || m.stop === null || m.stopping) return $.model;
        const ship = m.stop.ship;
        const text =
          ship === ''
            ? `Stopped ${shown.id}; ${$.props.flag.name} is off`
            : `Stopped ${shown.id}; everyone gets ${ship}`;
        return $.evolve({ stopping: true, error: null }).run(
          StopExperiment.make({ app, stage, id: shown.id, request: ship === '' ? {} : { ship } }).pipe(
            Command.match({
              onSuccess: () => ExperimentsMessage.Stopped({ text }),
              onFailure: (failure) => ExperimentsMessage.FailedStop({ reason: failureMessage(failure) }),
            }),
          ),
        );
      },
      Stopped: (msg) =>
        $.evolve({ stop: null, stopping: false }).send(ToastProvider, {
          _tag: 'RequestedAdd',
          toast: { id: `stop:${shown?.id ?? ''}`, title: msg.text, type: 'success' },
        }),
      FailedStop: (msg) => $.evolve({ stopping: false, error: msg.reason }),
      ClickedPast: (msg) => $.emit(ExperimentsEvents.Selected({ id: msg.id })),
    });
  },
  view: (h, model) => {
    const { flag, app, stage } = h.props;
    const list = AsyncResult.isSuccess(h.queries.experiments)
      ? h.queries.experiments.value.experiments
      : undefined;
    const all = (list ?? [])
      .filter((x) => x.flag === flag.name)
      .toSorted((a, b) => b.startedAt.localeCompare(a.startedAt));
    const running = all.find((x) => x.status === 'running');
    const shown = shownOf(h.props, h.queries.experiments);
    const past = all.filter((x) => x.status === 'stopped');
    // Whether one is running isn't known until they're read: the button waits for that.
    const canStart = list !== undefined && running === undefined && flag.declared;
    const start = canStart
      ? Button(h, { size: 's', variant: 'primary', icon: 'add-plus' })
          .on('click', ExperimentsMessage.ClickedStart())
          .children('Start experiment')
      : null;
    const dialog = model.starting
      ? StartExperimentDialog(h, {
          key: 'start',
          props: { app, stage, flag, time: h.props.time },
          onEmit: {
            Closed: () => ExperimentsMessage.ClosedStart(),
            Started: ({ id }) => ExperimentsMessage.StartedExperiment({ id }),
          },
        })
      : null;
    if (list === undefined) {
      const failure = failureOf(h.queries.experiments);
      return Panel(h, {
        title: 'Experiments',
        description: failure === undefined ? undefined : EXPERIMENTS_NOTE,
        flush: true,
        children: [
          failure === undefined
            ? h.div
                .class('grid gap-3 px-4 py-4')
                .attr('aria-busy', 'true')
                .children(
                  Array.from({ length: variantsOf(flag).length + 1 }, (_, i) =>
                    Skeleton(h, 'h-4 w-full').key(String(i)),
                  ),
                )
            : h.p.class('t-secondary px-4 py-4').attr('role', 'alert').children(failureMessage(failure)),
        ],
      });
    }
    return h.div.class('contents').children(
      shown !== undefined
        ? results(h, {
            flag,
            experiment: shown,
            result: shown.results !== undefined ? undefined : h.queries.results,
            start,
            stop: model.stop,
            stopping: model.stopping,
            error: model.error,
          })
        : flag.declared
          ? Panel(h, {
              title: 'Experiments',
              description: EXPERIMENTS_NOTE,
              actions: [start],
              children: [
                EmptyState(h, {
                  icon: 'flag',
                  title: 'No experiment running',
                  children: ['Starting one reshuffles who gets what and turns the flag on.'],
                }),
              ],
            })
          : // Nothing can be started here: one line says why.
            Panel(h, {
              title: 'Experiments',
              children: [h.p.class('t-small t-secondary').children('Only a declared flag can run one.')],
            }),
      past.length === 0 ? null : pastExperiments(h, past, shown?.id),
      dialog,
    );
  },
});

/** The experiment shown: the URL's, else the running one. */
const shownOf = (
  props: { readonly flag: FlagSummary; readonly experiment?: string | undefined },
  experiments: AsyncResult.AsyncResult<{ readonly experiments: ReadonlyArray<ListedExperiment> }, unknown>,
): ListedExperiment | undefined => {
  if (!AsyncResult.isSuccess(experiments)) return undefined;
  const all = experiments.value.experiments.filter((x) => x.flag === props.flag.name);
  return all.find((x) => x.id === props.experiment) ?? all.find((x) => x.status === 'running');
};

const results = (
  h: Html.H<ExperimentsMessage>,
  options: {
    readonly flag: FlagSummary;
    readonly experiment: ListedExperiment;
    /** The read of a past one's results; a running one's came with the list. */
    readonly result:
      | AsyncResult.AsyncResult<ExperimentResults, Parameters<typeof failureMessage>[0]>
      | undefined;
    readonly start: ReturnType<typeof Button<ExperimentsMessage>> | null;
    readonly stop: { readonly ship: string } | null;
    readonly stopping: boolean;
    readonly error: string | null;
  },
) => {
  const { flag, experiment: x } = options;
  const value =
    listedResults(x) ??
    (options.result !== undefined && AsyncResult.isSuccess(options.result)
      ? options.result.value
      : undefined);
  const failure = options.result === undefined ? undefined : failureOf(options.result);
  // The control is the flag's default; its name holds the note's place until the results say it.
  const control = value?.control ?? x.variants[0] ?? variantsOf(flag)[0]!;
  const winner = winnerOf(value);
  const ship = options.stop?.ship ?? '';
  const goal = x.goal.kind === 'event' ? h.code.class('mono').children(stepLabel(x.goal)) : stepLabel(x.goal);
  const title = h.id('experiments');
  return h.section
    .class('panel')
    .attr('aria-labelledby', title)
    .children(
      h.header.class('panel-header').children(
        h.div.class('panel-heading').children(
          h.div.class('flex min-w-0 flex-wrap items-center gap-2').children(
            h.h2.id(title).class('panel-title').children('Experiments'),
            StatusChip(
              h,
              x.status === 'running' ? 'info' : 'muted',
              x.status === 'running' ? 'Running' : 'Stopped',
            ),
            // Decided or not comes with the results: its place is held until then.
            value !== undefined
              ? Badge(h, value.decided ? 'Decided' : 'Not decided yet', value.decided ? 'ok' : undefined)
              : failure === undefined
                ? Skeleton(h, 'h-5 w-20').attr('aria-busy', 'true')
                : null,
          ),
          h.p
            .class('panel-description')
            .children(
              h.code.class('mono').children(x.id),
              ' · goal ',
              goal,
              ` · started ${relTime(x.startedAt)} by ${x.startedBy}`,
              x.stoppedAt === undefined
                ? ''
                : ` · stopped ${relTime(x.stoppedAt)}${x.shipped !== undefined ? `, shipped ${x.shipped}` : ', flag turned off'}`,
              ` · ${fmtNum(x.rollout)}% of users and sessions`,
            ),
        ),
        h.div
          .class('flex items-center gap-2')
          .children(
            x.status === 'running'
              ? Button(h, { size: 's' })
                  .on('click', ExperimentsMessage.ClickedStop())
                  .children('Stop experiment')
              : options.start,
          ),
      ),
      h.div
        .class('panel-body')
        .attr('data-flush', '')
        .children(
          value !== undefined
            ? resultsTable(h, value, variantsOf(flag))
            : failure !== undefined
              ? h.p.class('t-secondary px-4 py-4').attr('role', 'alert').children(failureMessage(failure))
              : h.div
                  .class('grid gap-3 px-4 py-4')
                  .attr('aria-busy', 'true')
                  .children(
                    Array.from({ length: Math.max(2, x.variants.length) }, (_, i) =>
                      Skeleton(h, 'h-4 w-full').key(String(i)),
                    ),
                  ),
        ),
      h.footer
        .class('panel-footer t-small t-secondary')
        .children(
          `Conversions count from each user’s or session’s first exposure. Decided when a variant’s chance to beat ${control} passes 95% or falls under 5%, with at least 100 users and sessions in each.${value?.sampled !== undefined && value.sampled < 1 ? ` Sampled: ${fmtPct(value.sampled)} of sessions.` : ''}`,
        ),
      x.status !== 'running'
        ? null
        : ConfirmDialog(h, {
            key: 'stop',
            open: options.stop !== null,
            title: `Stop ${x.id}?`,
            description: `Results stay on this page. After stopping, ${flag.name}:`,
            confirmLabel: ship === '' ? 'Stop and turn off' : `Stop and ship ${ship}`,
            running: options.stopping,
            error: options.error,
            onConfirm: ExperimentsMessage.ClickedConfirmStop(),
            onClose: ExperimentsMessage.RequestedCloseStop(),
            body: [
              h.div
                .class('grid gap-2')
                .attrs({ role: 'radiogroup', 'aria-label': 'After it stops' })
                .children(
                  [
                    ...x.variants.map((v) => ({
                      value: v,
                      label: [
                        `Ships `,
                        h.code.class('mono').children(v),
                        ' to everyone',
                        v === winner ? h.span.class('t-secondary').children(' · the winner') : null,
                      ],
                    })),
                    {
                      value: '',
                      label: [
                        'Turns off: everyone gets ',
                        h.code.class('mono').children(variantsOf(flag)[0] ?? 'false'),
                      ],
                    },
                  ].map((choice) =>
                    h.label
                      .key(`ship:${choice.value}`)
                      .class('choice items-center')
                      .children(
                        h.input
                          .class('check')
                          .attrs({
                            type: 'radio',
                            name: 'ship',
                            'aria-checked': ship === choice.value ? 'true' : 'false',
                          })
                          .checked(ship === choice.value)
                          .on('change', ExperimentsMessage.PickedShip({ ship: choice.value })),
                        h.span.children(choice.label),
                      ),
                  ),
                ),
            ],
          }),
    );
};

/** `+1.2`: a difference of two rates, in percentage points. */
const points = (d: number) => `${d >= 0 ? '+' : '−'}${Math.abs(d * 100).toFixed(1)}`;

/** A scale's end in points, without padding zeros: `+2`, `−0.5`. */
const pointsTick = tickLabel(points);

/**
 * The intervals' shared scale, in rate differences: zero and every end, out to round numbers a
 * little past them, which are labelled (`label`: the side the data reaches) under the column's name.
 */
const intervalDomain = (r: ExperimentResults) => {
  const intervals = r.variants.flatMap((v) => (v.interval === null ? [] : [v.interval]));
  // In points, where round numbers are whole or tenths.
  const low = Math.min(0, ...intervals.map((i) => i.low)) * 100;
  const high = Math.max(0, ...intervals.map((i) => i.high)) * 100;
  const pad = Math.max(high - low, 0.1) * 0.06;
  const round = (v: number) => linearAxis(v, { intervals: 1 }).domain[1];
  const lo = low < 0 ? -round(-low + pad) : -pad;
  const hi = high > 0 ? round(high + pad) : pad;
  return {
    lo: lo / 100,
    hi: hi / 100,
    label: { lo: low < 0, hi: high > 0 },
    /** The widest interval's figures, in `ch`: every row's bar gets the same room beside them. */
    textCh: Math.max(0, ...intervals.map((i) => `${points(i.low)} to ${points(i.high)}`.length)),
  };
};

/** Each variant's results against the control; every interval is drawn on one scale, so they compare by eye. */
const resultsTable = (
  h: Html.H<ExperimentsMessage>,
  r: ExperimentResults,
  variants: ReadonlyArray<string>,
) => {
  const domain = intervalDomain(r);
  const x = (d: number) => ((d - domain.lo) / (domain.hi - domain.lo)) * 100;
  // An end's label stays off zero's: a quarter of the bar apart at least.
  const apart = (end: number) => Math.abs(x(end) - x(0)) >= 25;
  const figures = { width: `${domain.textCh}ch` };
  const row = (v: VariantResult) => {
    const tone =
      v.interval === null ? undefined : v.interval.low > 0 ? 'ok' : v.interval.high < 0 ? 'bad' : undefined;
    const p = v.chanceToBeatControl;
    return h.tr.key(v.variant).children(
      h.td.children(
        h.span.class('flex items-center gap-2 whitespace-nowrap').children(
          h.span
            .class('legend-swatch')
            .attr('aria-hidden', 'true')
            .style({ background: variantColor(variants, v.variant) }),
          h.span.class('mono font-medium').children(v.variant),
          // A phone keeps the column narrow: the control is the default, listed first.
          v.variant === r.control ? Badge(h, 'Control').class('max-sm:hidden') : null,
        ),
      ),
      h.td.class('max-sm:hidden').attr('data-numeric', '').children(fmtNum(v.exposed)),
      h.td.class('max-sm:hidden').attr('data-numeric', '').children(fmtNum(v.converted)),
      h.td.attr('data-numeric', '').children(fmtPct(v.rate)),
      h.td.attr('data-numeric', '').children(
        v.lift === null
          ? h.span.class('t-secondary').children('—')
          : // A dot only once the interval clears zero: a lift that could still be noise stays plain.
            flagged(h, tone, `${v.lift > 0 ? '+' : v.lift < 0 ? '−' : ''}${fmtPct(Math.abs(v.lift))}`),
      ),
      h.td.class('result-interval').children(
        v.interval === null
          ? h.span.class('t-secondary').children('—')
          : h.span.class('flex items-center gap-3').children(
              h.span
                .class('interval-track')
                .attr('aria-hidden', 'true')
                .children(
                  // No difference: an interval that crosses it could still be noise.
                  h.span.class('interval-zero').style({ left: `${x(0)}%` }),
                  h.span
                    .class('interval-bar')
                    .attr('data-tone', tone)
                    .style({
                      left: `${x(v.interval.low)}%`,
                      width: `${Math.max(x(v.interval.high) - x(v.interval.low), 0.5)}%`,
                    }),
                ),
              h.span
                .class('t-secondary tabular shrink-0 whitespace-nowrap')
                .style(figures)
                .children(`${points(v.interval.low)} to ${points(v.interval.high)}`),
            ),
      ),
      h.td.attr('data-numeric', '').children(
        p === null
          ? h.span.class('t-secondary').children('—')
          : // The normal approximation reaches 0 and 1 long before the truth does.
            flagged(
              h,
              p > 0.95 ? 'ok' : p < 0.05 ? 'bad' : undefined,
              p > 0.99 ? '> 99%' : p < 0.01 ? '< 1%' : fmtPct(p),
            ),
      ),
    );
  };
  return h.div.class('results-frame').children(
    h.table.class('tbl results-table').children(
      h.thead.children(
        h.tr.children(
          h.th.children('Variant'),
          h.th.class('max-sm:hidden').attr('data-numeric', '').children('Exposed'),
          h.th.class('max-sm:hidden').attr('data-numeric', '').children('Converted'),
          h.th.attr('data-numeric', '').children('Rate'),
          h.th.attr('data-numeric', '').children('Lift'),
          // The name, and under it the bars' scale: zero, and the round number each side reaches.
          h.th.class('result-interval w-[34%]').children(
            h.span.class('flex flex-col gap-0.5').children(
              '95% interval, pts',
              domain.textCh > 0
                ? h.span
                    .class('interval-scale')
                    .attr('aria-hidden', 'true')
                    .children(
                      h.span.class('relative h-3 min-w-24 flex-1').children(
                        h.span
                          .class('absolute -translate-x-1/2')
                          .style({ left: `${x(0)}%` })
                          .children('0'),
                        domain.label.lo && apart(domain.lo)
                          ? h.span.class('absolute left-0').children(pointsTick(domain.lo))
                          : null,
                        domain.label.hi && apart(domain.hi)
                          ? h.span.class('absolute right-0').children(pointsTick(domain.hi))
                          : null,
                      ),
                      h.span.class('shrink-0 text-[13px]').style(figures),
                    )
                : null,
            ),
          ),
          h.th.attr('data-numeric', '').children(
            // Shorter on a phone, where the full name stays for screen readers.
            h.span.class('max-sm:sr-only').children('Chance to beat control'),
            h.span.class('sm:hidden').attr('aria-hidden', 'true').children('To beat control'),
          ),
        ),
      ),
      h.tbody.children(r.variants.map(row)),
    ),
  );
};

/** A figure, with a dot of its tone when it's news. */
const flagged = <M>(h: Html.H<M>, tone: 'ok' | 'bad' | undefined, text: string) =>
  tone === undefined
    ? h.span.children(text)
    : h.span.class('vital-value').children(h.span.class('tone-dot').attr('data-tone', tone), text);

const pastExperiments = (
  h: Html.H<ExperimentsMessage>,
  experiments: ReadonlyArray<Experiment>,
  selected: string | undefined,
) =>
  Panel(h, {
    title: 'Past experiments',
    description: 'Open one for its results',
    flush: true,
    children: [
      h.table
        .class('tbl')
        .attr('aria-label', 'Past experiments')
        .children(
          h.thead.children(
            h.tr.children(
              h.th.children('Experiment'),
              h.th.class('max-sm:hidden').children('Goal'),
              h.th.class('max-sm:hidden').children('Started'),
              h.th.children('Stopped'),
              h.th.children('Outcome'),
            ),
          ),
          h.tbody.children(
            experiments.map((x) => {
              const open = ExperimentsMessage.ClickedPast({ id: x.id });
              return h.tr
                .key(x.id)
                .attrs({
                  'data-clickable': '',
                  tabindex: '0',
                  'aria-selected': x.id === selected ? 'true' : 'false',
                })
                .on('click', open)
                .on('keydown', ({ key }) => (key === 'Enter' || key === ' ' ? open : undefined), {
                  preventDefault: true,
                })
                .children(
                  h.td.children(h.span.class('mono').children(x.id)),
                  h.td.class('max-sm:hidden').children(stepLabel(x.goal)),
                  h.td.class('max-sm:hidden whitespace-nowrap').children(relTime(x.startedAt)),
                  h.td.class('whitespace-nowrap').children(relTime(x.stoppedAt)),
                  h.td
                    .class('whitespace-nowrap')
                    .children(
                      x.shipped === undefined
                        ? h.span.class('t-secondary').children('Flag turned off')
                        : h.span.children('Shipped ', h.code.class('mono').children(x.shipped)),
                    ),
                );
            }),
          ),
        ),
    ],
  });
