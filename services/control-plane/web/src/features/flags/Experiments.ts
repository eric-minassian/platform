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
  ListedExperiment,
  type VariantResult,
} from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Effect, Schema, Stream } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, Subscription, UiSchema, type View } from 'effect/ui';
import { Html, HtmlCommand } from 'effect/ui/html';
import { ToastProvider } from 'effect/ui/kit';
import { stepLabel } from '#domain/analytics';
import { failureMessage, failureOf } from '#domain/errors';
import { fmtNum, fmtPct, relTime } from '#domain/format';
import { linearAxis, tickLabel } from '../../charts/axis.ts';
import { GetExperiment, ListExperiments } from '../../queries/flags.ts';
import { ConfirmDialog } from '../../ui/Confirm.ts';
import { ErrorState } from '../../ui/ErrorState.ts';
import { Icon } from '../../ui/Icon.ts';
import {
  Badge,
  Button,
  EmptyLoading,
  EmptyState,
  FailedRoom,
  Ghost,
  Panel,
  Skeleton,
  SkeletonText,
  StatusChip,
} from '../../ui/parts.ts';
import { Row } from '../../ui/rows.ts';
import { WhyOff } from '../../ui/WhyOff.ts';
import { StopExperiment } from './commands.ts';
import { variantColor, variantsOf } from './parts.ts';
import { StartExperimentDialog } from './StartExperiment.ts';

/**
 * The shown experiment's card: a new one takes focus, since Start went with the card it was on, as
 * it does for the Rules card's View experiment (`reveal`). While the experiments are read, or when
 * that failed, the card in its place takes it.
 */
const ExperimentCard = Html.ref('ExperimentCard', 'section');

/**
 * How long the shown card marks View experiment's arrival (its border's tint settling back): focus
 * alone shows nothing when the card was already in view.
 */
const LANDING_MS = 900;

const EXPERIMENTS_NOTE =
  'Split users and sessions between variants and measure which one reaches a goal more often.';
const EMPTY_NOTE = 'Starting one reshuffles who gets what and turns the flag on.';
/**
 * A flag the live deployment doesn't declare can't run one. Its card keeps a declared flag's shape,
 * which it's drawn in until the flag is read, and a line as long as that one's, so it lands still.
 */
const UNDECLARED_NOTE = 'Only a declared flag can run one. Declare it again and deploy.';
// Start's reason says why this flag can't, not what the card's line under it already says.
const UNDECLARED_WHY = "The live deployment doesn't declare this flag";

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
  /** The start dialog's exit ended: it goes. */
  ExitedStart: {},
  StartedExperiment: { id: Schema.String },
  ClickedStop: {},
  PickedShip: { ship: Schema.String },
  ClickedConfirmStop: {},
  RequestedCloseStop: {},
  Stopped: { text: Schema.String },
  FailedStop: { reason: Schema.String },
  ClickedPast: { id: Schema.String },
  /** The page asked for the shown card (`reveal`). */
  Revealed: {},
  /** The `n`th landing's tint has settled. */
  Landed: { n: Schema.Finite },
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
    /** What this browser last saw of them (`ExperimentsLoading`), drawn while they're read. */
    remembered: Schema.optional(
      Schema.Struct({ running: Schema.NullOr(ListedExperiment), past: Schema.Finite }),
    ),
    /** How many times the page asked for the shown card (View experiment): each new ask focuses it. */
    reveal: Schema.optional(Schema.Finite),
  }),
  model: Schema.Struct({
    /** The start dialog: `closing` keeps it drawn until its exit ends, and a fresh one opens next time. */
    start: Schema.Literals(['none', 'open', 'closing']),
    /**
     * Stopping `id`: the variant to ship to everyone, or `''` to turn the flag off, and the winner
     * when it's decided. Kept while the question closes (`open` false), so it fades out with the
     * words it had, after the experiment it names has stopped.
     */
    stop: Schema.NullOr(
      Schema.Struct({
        id: Schema.String,
        ship: Schema.String,
        winner: Schema.NullOr(Schema.String),
        open: Schema.Boolean,
      }),
    ),
    stopping: Schema.Boolean,
    error: Schema.NullOr(Schema.String),
    /** View experiment's presses, while the card shows its arrival (`LANDING_MS`); 0 when it doesn't. */
    landing: Schema.Finite,
  }),
  message: ExperimentsMessage,
  events: ExperimentsEvents,
  restore: (model) => ({
    ...model,
    start: 'none' as const,
    stop: null,
    stopping: false,
    error: null,
    landing: 0,
  }),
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
  init: () => ({ start: 'none' as const, stop: null, stopping: false, error: null, landing: 0 }),
  subscriptions: ({ props, model }) => [
    Subscription.make('reveal', props.reveal ?? 0, (n) =>
      n === 0 ? Stream.empty : Stream.succeed(ExperimentsMessage.Revealed()),
    ),
    ...(model.landing === 0
      ? []
      : [
          // Restarted by each press: the tint settles once after the last.
          Subscription.make('landing', model.landing, (n) =>
            Stream.fromEffect(Effect.sleep(LANDING_MS)).pipe(
              Stream.map(() => ExperimentsMessage.Landed({ n })),
            ),
          ),
        ]),
  ],
  update: ($, message) => {
    const { app, stage } = $.props;
    const shown = shownOf($.props, $.queries.experiments);
    const m = $.model;
    return ExperimentsMessage.match(message, {
      ClickedStart: () => $.evolve({ start: 'open' }),
      ClosedStart: () => $.evolve({ start: 'closing' }),
      ExitedStart: () => (m.start === 'closing' ? $.evolve({ start: 'none' }) : $.model),
      // Start went with the card it was on: focus goes on to the new experiment's card.
      StartedExperiment: (msg) =>
        $.evolve({ start: 'closing' })
          .emit(ExperimentsEvents.Selected({ id: msg.id }))
          .run(HtmlCommand.Focus.make({ ref: ExperimentCard }).pipe(Command.asNoop)),
      ClickedStop: () => {
        if (shown === undefined) return $.model;
        const results =
          listedResults(shown) ??
          (AsyncResult.isSuccess($.queries.results) ? $.queries.results.value : undefined);
        const winner = winnerOf(results) ?? null;
        // Decided: stopping ships the winner unless told otherwise.
        return $.evolve({ stop: { id: shown.id, ship: winner ?? '', winner, open: true }, error: null });
      },
      PickedShip: (msg) => (m.stop === null ? $.model : $.evolve({ stop: { ...m.stop, ship: msg.ship } })),
      RequestedCloseStop: () =>
        m.stopping || m.stop === null ? $.model : $.evolve({ stop: { ...m.stop, open: false }, error: null }),
      ClickedConfirmStop: () => {
        if (m.stop === null || !m.stop.open || m.stopping) return $.model;
        const { id, ship } = m.stop;
        const text =
          ship === '' ? `Stopped ${id}; ${$.props.flag.name} is off` : `Stopped ${id}; everyone gets ${ship}`;
        return $.evolve({ stopping: true, error: null }).run(
          StopExperiment.make({ app, stage, id, request: ship === '' ? {} : { ship } }).pipe(
            Command.match({
              onSuccess: () => ExperimentsMessage.Stopped({ text }),
              onFailure: (failure) => ExperimentsMessage.FailedStop({ reason: failureMessage(failure) }),
            }),
          ),
        );
      },
      Stopped: (msg) =>
        $.evolve({ stop: m.stop === null ? null : { ...m.stop, open: false }, stopping: false }).send(
          ToastProvider,
          {
            _tag: 'RequestedAdd',
            toast: { id: `stop:${m.stop?.id ?? ''}`, title: msg.text, type: 'success' },
          },
        ),
      FailedStop: (msg) => $.evolve({ stopping: false, error: msg.reason }),
      ClickedPast: (msg) => $.emit(ExperimentsEvents.Selected({ id: msg.id })),
      Revealed: () =>
        $.evolve({ landing: m.landing + 1 }).run(
          HtmlCommand.Focus.make({ ref: ExperimentCard }).pipe(Command.asNoop),
        ),
      Landed: (msg) => (msg.n === m.landing ? $.evolve({ landing: 0 }) : $.model),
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
      ? [
          Button(h, { size: 's', variant: 'primary', icon: 'add-plus' })
            .on('click', ExperimentsMessage.ClickedStart())
            .children('Start experiment'),
        ]
      : !flag.declared && running === undefined
        ? [
            WhyOff(h, {
              key: 'start-off',
              props: {
                label: 'Start experiment',
                why: UNDECLARED_WHY,
                icon: 'add-plus',
                size: 's',
                variant: 'primary',
              },
            }),
          ]
        : [];
    const dialog =
      model.start === 'none'
        ? null
        : StartExperimentDialog(h, {
            key: 'start',
            props: { app, stage, flag, time: h.props.time, open: model.start === 'open' },
            onEmit: {
              Closed: () => ExperimentsMessage.ClosedStart(),
              Started: ({ id }) => ExperimentsMessage.StartedExperiment({ id }),
              Exited: () => ExperimentsMessage.ExitedStart(),
            },
          });
    // The question outlives the card it was asked from: a stopped experiment leaves it.
    const stopped = model.stop === null ? undefined : all.find((x) => x.id === model.stop?.id);
    const stopDialog =
      model.stop === null || stopped === undefined
        ? null
        : stopQuestion(h, {
            flag,
            experiment: stopped,
            stop: model.stop,
            stopping: model.stopping,
            error: model.error,
          });
    if (list === undefined) {
      const failure = failureOf(h.queries.experiments);
      // The card the flag says it will be (none running, or its running one), as last seen.
      if (failure === undefined) {
        return ExperimentsLoading(h, {
          flag,
          running: h.props.remembered?.running ?? null,
          past: h.props.remembered?.past ?? 0,
          card: ExperimentCard,
        });
      }
      const room = failedRoom(flag, h.props.remembered?.running ?? undefined);
      const row = ErrorState(h, {
        key: 'error',
        props: { title: "Couldn't load the experiments", inline: true, failure },
      });
      // The failure in the card's place, in the room its body took while it was read. Whether one is
      // running isn't known, so Start stays off, as it is while they're read.
      return Panel(h, {
        title: 'Experiments',
        description: EXPERIMENTS_NOTE,
        actions:
          flag.state.experiment?.id === undefined
            ? [
                Button(h, { size: 's', variant: 'primary', icon: 'add-plus', disabled: true }).children(
                  'Start experiment',
                ),
              ]
            : [],
        children: [FailedRoom(h, room).children(row)],
      })
        .ref(ExperimentCard)
        .attr('tabindex', '-1');
    }
    return h.div.class('contents').children(
      shown !== undefined
        ? results(h, {
            flag,
            experiment: shown,
            result: shown.results !== undefined ? undefined : h.queries.results,
            start,
            landing: model.landing > 0,
          })
        : Panel(h, {
            title: 'Experiments',
            description: EXPERIMENTS_NOTE,
            actions: start,
            children: [
              EmptyState(h, {
                icon: 'flag',
                title: 'No experiment running',
                children: [flag.declared ? EMPTY_NOTE : UNDECLARED_NOTE],
              }),
            ],
          }),
      past.length === 0 ? null : pastExperiments(h, past, shown?.id),
      dialog,
      stopDialog,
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

const results = <S extends View.Children<ExperimentsMessage>>(
  h: Html.H<ExperimentsMessage>,
  options: {
    readonly flag: FlagSummary;
    readonly experiment: ListedExperiment;
    /** The read of a past one's results; a running one's came with the list. */
    readonly result:
      | AsyncResult.AsyncResult<ExperimentResults, Parameters<typeof failureMessage>[0]>
      | undefined;
    /** Start, on or off, where the flag can run one (a past one's card shows it). */
    readonly start: S;
    /** View experiment brought it: its border marks the arrival. */
    readonly landing: boolean;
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
  const goal = x.goal.kind === 'event' ? h.code.class('mono').children(stepLabel(x.goal)) : stepLabel(x.goal);
  const title = h.id('experiments');
  return h.section
    .class('panel')
    .ref(ExperimentCard)
    .attrs({ 'aria-labelledby': title, tabindex: '-1', 'data-landing': options.landing ? '' : undefined })
    .children(
      h.header.class('panel-header').children(
        h.div.class('panel-heading').children(
          h.div.class('flex min-w-0 flex-wrap items-center gap-2').children(
            h.h2.id(title).class('panel-title').children('Experiments'),
            StatusChip(
              h,
              x.status === 'running' ? 'ok' : 'muted',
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
            // Its goal leads: an experiment has no name, and its id (a ULID when started here)
            // says nothing to a person.
            .children(
              'Goal ',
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
              : h.span.class('contents').children(options.start),
          ),
      ),
      h.div
        .class('panel-body')
        .attr('data-flush', '')
        .children(
          value !== undefined
            ? resultsTable(h, value, variantsOf(flag))
            : failure !== undefined
              ? ErrorState(h, {
                  key: 'results-error',
                  props: {
                    title: "Couldn't load the results",
                    inline: true,
                    height: resultsRoom(x.variants.length),
                    failure,
                  },
                })
              : h.div
                  .class('grid gap-3 px-4 py-4')
                  .attr('aria-busy', 'true')
                  .children(
                    Array.from({ length: Math.max(2, x.variants.length) }, (_, i) =>
                      Skeleton(h, 'h-4 w-full').key(String(i)),
                    ),
                  ),
        ),
      h.footer.class('panel-footer t-small t-secondary').children(resultsNote(control, value?.sampled)),
    );
};

/** The room a past one's results take while they're read, px: a 16px line per variant, 12px apart, 16px round them. */
const resultsRoom = (variants: number) => {
  const lines = Math.max(2, variants);
  return 32 + lines * 16 + (lines - 1) * 12;
};

/**
 * The room the experiments' card took while they were read, under its title, px: a running one's
 * card is its results' head and a row per variant (`runningLoading`), and its note under them;
 * else the empty state with its line (`EmptyLoading`).
 */
const failedRoom = (flag: FlagSummary, seen: ListedExperiment | undefined) => {
  const id = flag.state.experiment?.id;
  // The empty state's line wraps once on a phone.
  if (id === undefined) return { wide: 164, narrow: 184 };
  // As `runningLoading` draws it: what this browser last saw of that one, else the flag's variants.
  // Its header's line and the note under the results wrap on a phone, 82px more than this card's
  // header and its row.
  const last = seen?.id === id ? seen : undefined;
  const read = last === undefined ? undefined : listedResults(last);
  const rows = read?.variants.length ?? (last?.variants ?? variantsOf(flag)).length;
  const px = 55 + rows * 35;
  return { wide: px, narrow: px + 82 };
};

/** How the results are counted and decided, under them. */
const resultsNote = (control: string, sampled: number | undefined) =>
  `Conversions count from each user's or session's first exposure. Decided when a variant's chance to beat ${control} passes 95% or falls under 5%, with at least 100 users and sessions in each.${sampled !== undefined && sampled < 1 ? ` Sampled: ${fmtPct(sampled)} of sessions.` : ''}`;

/** "Stop x?": what the flag does after, shipping a variant (the winner, once decided) or turning off. */
const stopQuestion = (
  h: Html.H<ExperimentsMessage>,
  options: {
    readonly flag: FlagSummary;
    readonly experiment: ListedExperiment;
    readonly stop: { readonly ship: string; readonly winner: string | null; readonly open: boolean };
    readonly stopping: boolean;
    readonly error: string | null;
  },
) => {
  const { flag, experiment: x, stop } = options;
  const { ship, winner } = stop;
  return ConfirmDialog(h, {
    key: `stop:${x.id}`,
    open: stop.open,
    title: `Stop the experiment on ${flag.name}?`,
    description: `Results stay on this page. After stopping, ${flag.name}:`,
    confirmLabel: ship === '' ? 'Stop and turn off' : `Stop and ship ${ship}`,
    running: options.stopping,
    error: options.error,
    onConfirm: ExperimentsMessage.ClickedConfirmStop(),
    onClose: ExperimentsMessage.RequestedCloseStop(),
    // Focus starts on the choice made, where the arrow keys change it.
    body: (first) => [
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
          ].map((choice) => {
            const radio = h.input
              .class('check')
              .attrs({
                type: 'radio',
                name: 'ship',
                'aria-checked': ship === choice.value ? 'true' : 'false',
              })
              .checked(ship === choice.value)
              .on('change', ExperimentsMessage.PickedShip({ ship: choice.value }));
            return h.label
              .key(`ship:${choice.value}`)
              .class('choice items-center')
              .children(ship === choice.value ? first(radio) : radio, h.span.children(choice.label));
          }),
        ),
    ],
  });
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
      h.td.attr('data-numeric', '').children(
        // No one exposed has no rate yet, not a rate of nothing.
        v.exposed === 0 ? h.span.class('t-secondary').children('—') : fmtPct(v.rate),
      ),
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
      resultsHead(
        h,
        domain.textCh > 0
          ? [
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
            ]
          : null,
      ),
      h.tbody.children(r.variants.map(row)),
    ),
  );
};

/** The results' header; under the interval's name, the bars' scale (`scale`) when they have one. */
const resultsHead = <M, S extends View.Children<M>>(h: Html.H<M>, scale: S | null) =>
  h.thead.children(
    h.tr.children(
      h.th.children('Variant'),
      h.th.class('max-sm:hidden').attr('data-numeric', '').children('Exposed'),
      h.th.class('max-sm:hidden').attr('data-numeric', '').children('Converted'),
      h.th.attr('data-numeric', '').children('Rate'),
      // Room for a decided lift's dot whether or not it has one yet: the columns to its left take
      // what's over, so they'd move as the results land.
      h.th.class('sm:w-24').attr('data-numeric', '').children('Lift'),
      // The name, and under it the bars' scale: zero, and the round number each side reaches.
      h.th
        .class('result-interval w-[34%]')
        .children(
          h.span
            .class('flex flex-col gap-0.5')
            .children(
              '95% interval, pts',
              scale === null
                ? null
                : h.span.class('interval-scale').attr('aria-hidden', 'true').children(scale),
            ),
        ),
      h.th.attr('data-numeric', '').children(
        // Shorter on a phone, where the full name stays for screen readers.
        h.span.class('max-sm:sr-only').children('Chance to beat control'),
        h.span.class('sm:hidden').attr('aria-hidden', 'true').children('To beat control'),
      ),
    ),
  );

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
        .class('tbl table-fixed')
        .attr('aria-label', 'Past experiments')
        .children(
          // Each by its goal: an experiment has no name, and its id says nothing to a person.
          pastHead(h),
          h.tbody.children(
            experiments.map((x) => {
              return Row(h, {
                open: ExperimentsMessage.ClickedPast({ id: x.id }),
                selected: x.id === selected,
              })
                .key(x.id)
                .children(
                  h.td.children(stepLabel(x.goal)),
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

/** The past experiments' header: set widths, so the rows' words don't move the columns as they land. */
const pastHead = <M>(h: Html.H<M>) =>
  h.thead.children(
    h.tr.children(
      h.th.children('Goal'),
      h.th.class('w-28 max-sm:hidden').children('Started'),
      h.th.class('w-24 sm:w-28').children('Stopped'),
      h.th.class('w-36 sm:w-44').children('Outcome'),
    ),
  );

/**
 * The experiments' cards while they're read, as the flag says they'll be and in the shape this
 * browser last saw: its running one's card (its words, a row per variant, the scale under the
 * interval's name) and the past ones' rows (`past`). Without the flag, as it is with none running:
 * its note, Start, its empty words.
 */
export const ExperimentsLoading = <M>(
  h: Html.H<M>,
  options: {
    readonly flag?: FlagSummary | undefined;
    readonly running?: ListedExperiment | null | undefined;
    readonly past?: number | undefined;
    /** The ref of the card it holds the place of, inside the component that draws it. */
    readonly card?: typeof ExperimentCard | undefined;
  } = {},
) => {
  const { flag } = options;
  const id = flag?.state.experiment?.id;
  const past = options.past ?? 0;
  const card =
    id !== undefined && flag !== undefined
      ? runningLoading(h, flag, options.running?.id === id ? options.running : undefined, options.card)
      : Panel(h, {
          title: 'Experiments',
          description: EXPERIMENTS_NOTE,
          actions: [
            Ghost(h, 'rounded-(--radius-control)', [
              h.span
                .class('btn')
                .attrs({ 'data-size': 's', 'data-variant': 'primary' })
                .children(h.span.class('inline-flex').children(Icon(h, 'add-plus')), 'Start experiment'),
            ]),
          ],
          children: [
            EmptyLoading(h, { body: flag === undefined || flag.declared ? EMPTY_NOTE : UNDECLARED_NOTE }),
          ],
        });
  return past === 0
    ? card
    : h.div.class('contents').children(
        card,
        Panel(h, {
          title: 'Past experiments',
          description: 'Open one for its results',
          flush: true,
          children: [
            h.table
              .class('tbl table-fixed')
              .attrs({ 'aria-label': 'Past experiments', 'aria-busy': 'true' })
              .children(
                pastHead(h),
                h.tbody.children(
                  Array.from({ length: past }, (_, i) =>
                    h.tr
                      .key(String(i))
                      .children(
                        h.td.children(SkeletonText(h, 'item.saved')),
                        h.td.class('max-sm:hidden whitespace-nowrap').children(SkeletonText(h, '3w ago')),
                        h.td.class('whitespace-nowrap').children(SkeletonText(h, '2w ago')),
                        h.td.class('whitespace-nowrap').children(SkeletonText(h, 'Shipped cards')),
                      ),
                  ),
                ),
              ),
          ],
        }),
      );
};

/**
 * A running experiment's card while it's read: its chips, its line in the words it had (`seen`, as
 * this browser last saw it; else a typical line's), Stop, a row per variant and the note under them.
 */
const runningLoading = <M>(
  h: Html.H<M>,
  flag: FlagSummary,
  seen: ListedExperiment | undefined,
  card: typeof ExperimentCard | undefined,
) => {
  const read = seen === undefined ? undefined : listedResults(seen);
  const variants = seen?.variants ?? variantsOf(flag);
  const rows = read?.variants.map((v) => v.variant) ?? variants;
  const control = read?.control ?? variants[0] ?? 'false';
  const words = (text: string) => SkeletonText(h, text);
  const mono = (text: string) => h.code.class('mono').children(SkeletonText(h, text));
  const x = seen ?? {
    id: flag.state.experiment?.id ?? 'x_experiment',
    goal: { kind: 'event' as const, name: 'item.saved' },
    startedAt: undefined,
    startedBy: 'someone',
    rollout: flag.state.rollout,
  };
  const section = h.section.class('panel').attrs({
    'aria-label': 'Experiments',
    'aria-busy': 'true',
    tabindex: card === undefined ? undefined : '-1',
  });
  return (card === undefined ? section : section.ref(card)).children(
    h.header
      .class('panel-header')
      .children(
        h.div
          .class('panel-heading')
          .children(
            h.div
              .class('flex min-w-0 flex-wrap items-center gap-2')
              .children(
                h.h2.class('panel-title').children('Experiments'),
                StatusChip(h, 'ok', 'Running'),
                Skeleton(h, 'h-5 w-20'),
              ),
            h.p
              .class('panel-description')
              .children(
                words('Goal '),
                x.goal.kind === 'event' ? mono(stepLabel(x.goal)) : words(stepLabel(x.goal)),
                words(
                  ` · started ${x.startedAt === undefined ? '9d ago' : relTime(x.startedAt)} by ${x.startedBy}`,
                ),
                words(` · ${fmtNum(x.rollout)}% of users and sessions`),
              ),
          ),
        h.div
          .class('flex items-center gap-2')
          .children(
            Ghost(h, 'rounded-(--radius-control)', [
              h.span.class('btn').attr('data-size', 's').children('Stop experiment'),
            ]),
          ),
      ),
    h.div
      .class('panel-body')
      .attr('data-flush', '')
      .children(
        h.div.class('results-frame').children(
          h.table
            .class('tbl results-table')
            .attr('aria-hidden', 'true')
            .children(
              resultsHead(
                h,
                // A scale's line, unless the results had no interval to draw one for.
                read !== undefined && intervalDomain(read).textCh === 0
                  ? null
                  : [h.span.class('relative h-3 min-w-24 flex-1')],
              ),
              h.tbody.children(
                rows.map((v) =>
                  h.tr
                    .key(v)
                    .children(
                      h.td.children(
                        h.span
                          .class('flex items-center gap-2 whitespace-nowrap')
                          .children(
                            h.span.class('legend-swatch').style({ background: variantColor(variants, v) }),
                            h.span.class('mono font-medium').children(words(v)),
                            v === control
                              ? Ghost(h, 'rounded-full', [Badge(h, 'Control')]).class('max-sm:hidden')
                              : null,
                          ),
                      ),
                      h.td.class('max-sm:hidden').attr('data-numeric', '').children(words('21.1K')),
                      h.td.class('max-sm:hidden').attr('data-numeric', '').children(words('1.7K')),
                      h.td.attr('data-numeric', '').children(words('8.1%')),
                      h.td.attr('data-numeric', '').children(words('+15%')),
                      h.td
                        .class('result-interval')
                        .children(
                          h.span
                            .class('flex items-center gap-3')
                            .children(h.span.class('interval-track'), words('+0.7 to +1.7')),
                        ),
                      h.td.attr('data-numeric', '').children(words('> 99%')),
                    ),
                ),
              ),
            ),
        ),
      ),
    h.footer.class('panel-footer t-small t-secondary').children(resultsNote(control, read?.sampled)),
  );
};
