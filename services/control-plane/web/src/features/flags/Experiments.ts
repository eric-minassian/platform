/**
 * A flag's experiments: the one running, with its results so far, and Stop, which asks what the flag
 * serves after; Start, where none runs; and the past ones, each opening its results in place (the
 * URL's `experiment`). A running one's results come with the list and are read again while it runs; a
 * past one's are read when it's opened.
 */
import { FlagSummary, flagVariants, type ListedExperiment } from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { ToastProvider } from 'effect/ui/kit';
import { stepLabel } from '#domain/analytics';
import { splitOf } from '#domain/compare';
import { failureMessage, failureOf } from '#domain/errors';
import { agoFormat, counted, fmtPct, momentFormat } from '#domain/format';
import { TimeSearch } from '#domain/time';
import { GetExperiment, ListExperiments } from '../../queries/flags.ts';
import { ConsoleKey } from '../../shell/ConsoleKey.ts';
import { ErrorState } from '../../ui/ErrorState.ts';
import { awaited, heldHeight, heldRoom, HoldsHeights } from '../../ui/held.ts';
import { HelpTip } from '../../ui/HelpTip.ts';
import { Icon } from '../../ui/Icon.ts';
import { Button, Section, Skeleton, SkeletonText, Status } from '../../ui/parts.ts';
import { ReviewDialog } from '../../ui/Review.ts';
import { FocusFlag } from './changes.ts';
import { StopExperiment } from './commands.ts';
import { ResultsTable, ResultsText } from './Results.ts';
import { defaultOf, share, variantLabel } from './settings.ts';
import { StartExperimentDialog } from './StartExperiment.ts';

/** Turning the flag off after, among the variants it could serve instead. */
const OFF = '';

/** Start, or Stop in its place once one runs: focus goes to it, as the button that asked has gone. */
const ACT_ID = 'flag-experiment-act';
const focusAct = FocusFlag.make({ id: ACT_ID }).pipe(Command.asNoop);

const ExperimentsMessage = UiSchema.TaggedEnum({
  ClickedStart: {},
  ClosedStart: {},
  ClickedStop: {},
  ClosedStop: {},
  PickedAfter: { after: Schema.String },
  ConfirmedStop: {},
  Stopped: { text: Schema.String },
  FailedStop: { reason: Schema.String },
  ToggledPast: { id: Schema.String },
});
type ExperimentsMessage = typeof ExperimentsMessage.Type;

export const ExperimentsEvents = UiSchema.TaggedEnum({
  /** The past experiment whose results show (the URL's `experiment`); none for null. */
  Opened: { id: Schema.NullOr(Schema.String) },
});

export const Experiments = Html.component({
  name: 'FlagExperiments',
  props: Schema.Struct({
    app: AppName,
    stage: StageName,
    flag: FlagSummary,
    /** The past experiment that's open. */
    experiment: Schema.optional(Schema.String),
    time: TimeSearch,
  }),
  model: Schema.Struct({
    starting: Schema.Boolean,
    /**
     * Stopping one: what the flag serves after, once chosen, `''` for off. It's kept as the question
     * closes, with the experiment it asked about.
     */
    stop: Schema.NullOr(
      Schema.Struct({ id: Schema.String, after: Schema.NullOr(Schema.String), open: Schema.Boolean }),
    ),
    error: Schema.NullOr(Schema.String),
  }),
  message: ExperimentsMessage,
  events: ExperimentsEvents,
  reads: { prefs: { owner: ConsoleKey, optional: true } },
  restore: () => ({ starting: false, stop: null, error: null }),
  queries: {
    experiments: { query: ListExperiments, args: ({ props }) => ({ app: props.app, stage: props.stage }) },
    results: {
      query: GetExperiment,
      args: ({ props, queries }) => {
        const past = AsyncResult.isSuccess(queries.experiments)
          ? queries.experiments.value.experiments.find(
              (x) => x.id === props.experiment && x.flag === props.flag.name && x.results === undefined,
            )
          : undefined;
        return past === undefined ? undefined : { app: props.app, stage: props.stage, id: past.id };
      },
    },
  },
}).make({
  init: () => ({ starting: false, stop: null, error: null }),
  update: ($, message) => {
    const { app, stage, flag } = $.props;
    const { stop } = $.model;
    return ExperimentsMessage.match(message, {
      ClickedStart: () => $.evolve({ starting: true }),
      ClosedStart: () => $.evolve({ starting: false }).run(focusAct),
      ClickedStop: () => {
        const id = flag.state.experiment?.id;
        return id === undefined ? $.model : $.evolve({ stop: { id, after: null, open: true }, error: null });
      },
      ClosedStop: () => $.evolve({ stop: stop === null ? null : { ...stop, open: false }, error: null }),
      PickedAfter: ({ after }) => $.evolve({ stop: stop === null ? null : { ...stop, after } }),
      ConfirmedStop: () => {
        if (stop === null || stop.after === null) return $.model;
        const { id, after } = stop;
        return $.evolve({ error: null }).run(
          StopExperiment.make({ app, stage, id, request: after === OFF ? {} : { ship: after } }).pipe(
            Command.match({
              onSuccess: () =>
                ExperimentsMessage.Stopped({
                  text:
                    after === OFF
                      ? `Stopped the experiment and turned off ${flag.name} on ${stage}`
                      : `Stopped the experiment: everyone on ${stage} gets ${variantLabel(flag, after)}`,
                }),
              onFailure: (failure) => ExperimentsMessage.FailedStop({ reason: failureMessage(failure) }),
            }),
            // Closed once the experiments are read anew, so the card behind it is what it became.
            Command.afterRefetch('5 seconds'),
          ),
        );
      },
      Stopped: ({ text }) =>
        $.evolve({ stop: stop === null ? null : { ...stop, open: false } })
          .run(focusAct)
          .send(ToastProvider, {
            _tag: 'RequestedAdd',
            toast: { id: `experiment:${stage}:${flag.name}`, title: text, type: 'success' },
          }),
      FailedStop: ({ reason }) => $.evolve({ error: reason }),
      ToggledPast: ({ id }) =>
        $.emit(ExperimentsEvents.Opened({ id: $.props.experiment === id ? null : id })),
    });
  },
  view: (h, model) => {
    const { app, stage, flag, time, experiment } = h.props;
    const { experiments, results } = h.queries;
    const failure = failureOf(experiments);
    const own = AsyncResult.isSuccess(experiments)
      ? experiments.value.experiments.filter((x) => x.flag === flag.name)
      : undefined;
    const running = own?.find((x) => x.status === 'running');
    const past = own?.filter((x) => x.status === 'stopped') ?? [];
    const held = `experiment:${app}/${stage}/${flag.name}/${experiment ?? ''}`;
    const stopped = model.stop === null ? undefined : own?.find((x) => x.id === model.stop?.id);
    // An undeclared flag can't run one: only what it ran before is left to show.
    if (own !== undefined && !flag.declared && own.length === 0) return h.div.class('hidden');
    const day = momentFormat(h.reads.prefs?.utc === true, 'minute');
    const ago = agoFormat(h.reads.prefs?.utc === true);
    return Section(h, {
      title: 'Experiment',
      beside: [
        HelpTip(h, {
          key: 'help',
          props: {
            label: 'What an experiment measures',
            text: 'It splits users and sessions between the variants and counts which reach a goal, from the first time the flag answers each. The interval holds the true difference 95 times in 100.',
          },
        }),
      ],
      end:
        own === undefined
          ? failure === undefined && flag.declared
            ? [Skeleton(h, 'h-7 w-[121px]')]
            : undefined
          : running !== undefined
            ? [
                Button(h, { size: 's' })
                  .key('stop')
                  .id(ACT_ID)
                  .on('click', ExperimentsMessage.ClickedStop())
                  .children('Stop experiment'),
              ]
            : flag.declared
              ? [
                  Button(h, { size: 's' })
                    .key('start')
                    .id(ACT_ID)
                    .on('click', ExperimentsMessage.ClickedStart())
                    .children('Start experiment'),
                ]
              : undefined,
      children: [
        own === undefined
          ? failure === undefined
            ? h.div
                .key('loading')
                .class('flag-exp-wait')
                .attrs({ 'aria-busy': 'true', 'data-open': experiment ? '' : undefined })
                .style({ minHeight: heldHeight(held) })
                .children(
                  h.p.class('flag-exp-line').children(SkeletonText(h, 'None is running on this flag.')),
                )
            : ErrorState(h, {
                key: 'failed',
                props: { title: 'Couldn’t load the experiments', failure, inline: true },
              })
          : h.div
              .key('read')
              .class('grid gap-4')
              .style(heldRoom(held, awaited(results)))
              .onMount(HoldsHeights({ key: held, reading: awaited(results) }))
              .children(
                running === undefined
                  ? h.p
                      .class('flag-exp-line')
                      .children(
                        flag.declared
                          ? past.length === 0
                            ? 'None has run on this flag.'
                            : 'None is running.'
                          : 'It isn’t declared any more, so none can start.',
                      )
                  : h.div
                      .class('grid gap-3')
                      .children(
                        h.div
                          .class('flag-exp-line')
                          .children(
                            Status(h, 'info', 'Running'),
                            h.span.children('since ', day(running.startedAt), ` by ${running.startedBy}`),
                            goalText(h, running),
                            h.span.children(shareText(running)),
                          ),
                        running.results === undefined
                          ? h.p.class('flag-exp-line').children('Its results couldn’t be read this time.')
                          : [
                              ResultsTable(h, { outcome: running.results, flag }).key('table'),
                              ResultsText(h, { outcome: running.results, flag, over: false }).key('text'),
                            ],
                      ),
                past.length === 0
                  ? null
                  : h.div.class('flag-past').children(
                      h.h3.class('flag-past-title').children('Past experiments'),
                      h.ul.children(
                        past.map((x) => {
                          const open = x.id === experiment;
                          return h.li
                            .key(x.id)
                            .attr('data-open', open ? '' : undefined)
                            .children(
                              h.button
                                .class('flag-past-row')
                                .attrs({ type: 'button', 'aria-expanded': open ? 'true' : 'false' })
                                .on('click', ExperimentsMessage.ToggledPast({ id: x.id }))
                                .children(
                                  goalText(h, x),
                                  h.span.class('t-secondary').children(endText(flag, x)),
                                  h.time
                                    .class('t-secondary tabular')
                                    .attrs({
                                      datetime: x.stoppedAt ?? x.startedAt,
                                      title: day(x.stoppedAt ?? x.startedAt),
                                    })
                                    .children(ago(x.stoppedAt ?? x.startedAt)),
                                  Icon(h, 'chevron-down', 's'),
                                ),
                              open ? pastResults(h, { flag, experiment: x, results }) : null,
                            );
                        }),
                      ),
                    ),
              ),
        StartExperimentDialog(h, {
          key: 'start-dialog',
          props: { app, stage, flag, time, open: model.starting },
          onEmit: { Closed: () => ExperimentsMessage.ClosedStart() },
        }),
        ReviewDialog(h, {
          key: 'stop-dialog',
          open: model.stop?.open === true,
          title: `Stop the experiment on ${flag.name}`,
          where: { app, stage },
          target: ['flag ', h.span.class('mono').children(flag.name)],
          description: 'Its results stay on this page. Once it stops, everyone gets the same:',
          confirmLabel: 'Stop experiment',
          notReady: model.stop?.after === null ? UNCHOSEN : undefined,
          running: h.isRunning(StopExperiment),
          error: model.error,
          onConfirm: ExperimentsMessage.ConfirmedStop(),
          onClose: ExperimentsMessage.ClosedStop(),
          body: (first) => [
            h.div
              .class('grid gap-2')
              .attrs({ role: 'radiogroup', 'aria-label': 'After it stops' })
              .children(
                [
                  ...(stopped?.variants ?? flagVariants(flag.state)).map((variant) => ({
                    value: variant,
                    label: variantLabel(flag, variant),
                    note: rateText(stopped, variant),
                  })),
                  {
                    value: OFF,
                    label:
                      flag.variants === undefined
                        ? 'Turn the flag off'
                        : `Turn the flag off: everyone gets ${defaultOf(flag.state)}`,
                    note: undefined,
                  },
                ].map(({ value, label, note }, i) => {
                  const radio = h.input
                    .class('check')
                    .attrs({ type: 'radio', name: 'after' })
                    .checked(model.stop?.after === value)
                    .on('change', ExperimentsMessage.PickedAfter({ after: value }));
                  return h.label
                    .key(`after:${value}`)
                    .class('choice items-center')
                    .children(
                      i === 0 ? first(radio) : radio,
                      h.span.children(value === OFF ? label : `Everyone gets ${label}`),
                      note === undefined ? null : h.span.class('t-secondary').children(note),
                    );
                }),
              ),
            model.stop?.after === null
              ? h.p.key('needs').class('field-hint').attr('role', 'status').children(`${UNCHOSEN}.`)
              : null,
          ],
        }),
      ],
    });
  },
});

/** Why the stop can't go ahead yet. */
const UNCHOSEN = 'Choose what the flag serves after';

/** What it counts: an experiment has no name, so its goal says which it is. */
const goalText = (h: Html.H<ExperimentsMessage>, x: Pick<ListedExperiment, 'goal'>) =>
  h.span
    .class('truncate')
    .children(
      'Goal ',
      x.goal.kind === 'event'
        ? h.span.class('mono').children(stepLabel(x.goal))
        : h.span.children('a view of ', h.span.class('mono').children(x.goal.route)),
    );

const shareText = (x: Pick<ListedExperiment, 'split' | 'rollout'>) =>
  `Split ${splitOf(x.split).shares} over ${share(x.rollout)} of users and sessions`;

/** How long it ran, in its own scale: "12 days", "5 hours", "under an hour". */
const ranFor = (x: Pick<ListedExperiment, 'startedAt' | 'stoppedAt'>) => {
  const hours =
    x.stoppedAt === undefined ? 0 : (Date.parse(x.stoppedAt) - Date.parse(x.startedAt)) / 3_600_000;
  return hours < 1
    ? 'under an hour'
    : hours < 48
      ? counted(Math.round(hours), 'hour')
      : counted(Math.round(hours / 24), 'day');
};

/** What came of it: `everyone got cards`. */
const endText = (flag: FlagSummary, x: Pick<ListedExperiment, 'shipped' | 'startedAt' | 'stoppedAt'>) =>
  `Ran ${ranFor(x)}, then ${x.shipped === undefined ? 'turned off' : `everyone got ${variantLabel(flag, x.shipped)}`}`;

/** How a variant did so far, beside the choice of it. */
const rateText = (x: ListedExperiment | undefined, variant: string): string | undefined => {
  const result = x?.results?.variants.find((v) => v.variant === variant);
  return result === undefined || result.exposed === 0 ? undefined : `${fmtPct(result.rate)} converted`;
};

/** A past one's results, read once it's opened. */
const pastResults = (
  h: Html.H<ExperimentsMessage>,
  options: {
    readonly flag: FlagSummary;
    readonly experiment: ListedExperiment;
    readonly results: AsyncResult.AsyncResult<typeof GetExperiment.success.Type, unknown>;
  },
) => {
  const { flag, experiment: x, results } = options;
  const failure = failureOf(results as Parameters<typeof failureOf>[0]);
  const read =
    AsyncResult.isSuccess(results) && results.value.experiment.id === x.id ? results.value : undefined;
  return h.div.class('flag-past-open').children(
    h.p
      .class('flag-exp-line')
      .children(h.span.children(`Started by ${x.startedBy}`), h.span.children(shareText(x))),
    read !== undefined
      ? [
          ResultsTable(h, { outcome: read, flag }).key('table'),
          ResultsText(h, { outcome: read, flag, over: true }).key('text'),
        ]
      : failure !== undefined
        ? ErrorState(h, {
            key: 'failed',
            props: { title: 'Couldn’t load the results', failure, inline: true },
          })
        : [
            h.div
              .key('loading')
              .class('table-frame flag-past-loading')
              .attr('aria-busy', 'true')
              .children(
                x.variants.map((variant) =>
                  h.div.key(variant).children(SkeletonText(h, `${variant} 1,000 12.3% 45 of 367 +1.2 pts`)),
                ),
              ),
            h.p
              .key('verdict')
              .class('flag-verdict')
              .children(SkeletonText(h, 'Conversion with on +2.9 pts (+2.3 to +3.5), higher than with off.')),
          ],
  );
};
