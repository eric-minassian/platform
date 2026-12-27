/**
 * Starting an experiment on a flag: a goal (one of the app's own events, or a view of one of its
 * pages), a split by weight between its variants, and the share of users and sessions in it. It's
 * reviewed as any change is, since who gets what is drawn again and the flag turns on.
 */
import { AnalyticsStep, FlagSummary, flagVariants, PROD_STAGE } from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { ToastProvider } from 'effect/ui/kit';
import { liveOn } from '#domain/deployments';
import { failureMessage } from '#domain/errors';
import { inSentence } from '#domain/format';
import { TimeSearch } from '#domain/time';
import { resolutionOf } from '#domain/view';
import { GetBreakdown } from '../../queries/analytics.ts';
import { GetAppSummary } from '../../queries/apps.ts';
import { GetDeployment } from '../../queries/deployments.ts';
import { ListEvents } from '../../queries/events.ts';
import { windowArgs } from '../../queries/window.ts';
import { ReviewDialog } from '../../ui/Review.ts';
import { StepSelect, stepOptionsOf } from '../events/steps.ts';
import { StartExperiment } from './commands.ts';
import { variantLabel } from './settings.ts';

/** What a start still needs, in the form's order; empty once it can start. */
const needsOf = (
  variants: ReadonlyArray<string>,
  model: {
    readonly goal: AnalyticsStep | null;
    readonly split: Readonly<Record<string, number>>;
    readonly rollout: number;
  },
): ReadonlyArray<string> => {
  const [control = '', ...others] = variants;
  return [
    ...(model.goal === null ? ['a goal'] : []),
    ...((model.split[control] ?? 0) > 0 ? [] : ['a weight on the control']),
    ...(others.some((v) => (model.split[v] ?? 0) > 0) ? [] : ['a weight on another variant']),
    ...(model.rollout > 0 ? [] : ['a share in the experiment']),
  ];
};

/** `Needs a goal and a weight on the control` */
const needsText = (needs: ReadonlyArray<string>) => `Needs ${inSentence(needs)}`;

/** A number field's value, clamped; a field emptied while typing keeps the last good number. */
const numberOf = (value: string, last: number) => {
  const n = Number(value);
  return value.trim() === '' || !Number.isFinite(n) ? last : Math.max(0, Math.min(100, n));
};

const evenly = (variants: ReadonlyArray<string>) => Math.round(100 / variants.length);

const StartMessage = UiSchema.TaggedEnum({
  PickedGoal: { goal: Schema.optional(AnalyticsStep) },
  EditedWeight: { variant: Schema.String, value: Schema.String },
  EditedRollout: { value: Schema.String },
  Confirmed: {},
  Closed: {},
  Started: {},
  Failed: { reason: Schema.String },
});

export const StartEvents = UiSchema.TaggedEnum({ Closed: {} });

export const StartExperimentDialog = Html.component({
  name: 'StartExperimentDialog',
  props: Schema.Struct({
    app: AppName,
    stage: StageName,
    flag: FlagSummary,
    time: TimeSearch,
    open: Schema.Boolean,
  }),
  model: Schema.Struct({
    goal: Schema.NullOr(AnalyticsStep),
    split: Schema.Record(Schema.String, Schema.Finite),
    rollout: Schema.Finite,
    error: Schema.NullOr(Schema.String),
  }),
  message: StartMessage,
  events: StartEvents,
  restore: false,
  // The goals it offers: the live manifest's events, the ones seen, and the busiest pages (the
  // Events and Traffic pages' reads, with the same args), read once it's opened.
  queries: {
    summary: {
      query: GetAppSummary,
      args: ({ props }) => (props.open ? { app: props.app } : undefined),
    },
    live: {
      query: GetDeployment,
      args: ({ props, queries }) => liveOn(queries.summary, props.stage),
    },
    seen: {
      query: ListEvents,
      args: ({ props }) =>
        props.open
          ? {
              app: props.app,
              stage: props.stage,
              window: windowArgs(props.time, 0),
              res: resolutionOf(props.time),
            }
          : undefined,
    },
    pages: {
      query: GetBreakdown,
      args: ({ props }) =>
        props.open
          ? { app: props.app, stage: props.stage, window: windowArgs(props.time, 0), by: 'page' as const }
          : undefined,
    },
  },
}).make({
  init: ({ props }) => {
    const variants = flagVariants(props.flag.state);
    return {
      goal: null,
      split: Object.fromEntries(variants.map((v) => [v, evenly(variants)])),
      rollout: 100,
      error: null,
    };
  },
  update: ($, message) => {
    const { app, stage, flag } = $.props;
    const { goal, split, rollout } = $.model;
    return StartMessage.match(message, {
      PickedGoal: (msg) => $.evolve({ goal: msg.goal ?? null }),
      EditedWeight: ({ variant, value }) =>
        $.evolve({ split: { ...split, [variant]: numberOf(value, split[variant] ?? 0) } }),
      EditedRollout: ({ value }) => $.evolve({ rollout: numberOf(value, rollout) }),
      Confirmed: () => {
        const variants = flagVariants(flag.state);
        if (goal === null || needsOf(variants, $.model).length > 0) return $.model;
        const uneven = variants.some((v) => split[v] !== evenly(variants));
        return $.evolve({ error: null }).run(
          StartExperiment.make({
            app,
            stage,
            flag: flag.name,
            request: { goal, rollout, ...(uneven ? { split } : {}) },
          }).pipe(
            Command.match({
              onSuccess: () => StartMessage.Started(),
              onFailure: (failure) => StartMessage.Failed({ reason: failureMessage(failure) }),
            }),
            // Closed once the experiments are read anew: it's there when the dialog goes.
            Command.afterRefetch('5 seconds'),
          ),
        );
      },
      Closed: () => $.evolve({ error: null }).emit(StartEvents.Closed()),
      Started: () =>
        $.send(ToastProvider, {
          _tag: 'RequestedAdd',
          toast: {
            id: `experiment:${stage}:${flag.name}`,
            title: `Started an experiment on ${flag.name} on ${stage}`,
            type: 'success',
          },
        }).emit(StartEvents.Closed()),
      Failed: ({ reason }) => $.evolve({ error: reason }),
    });
  },
  view: (h, model) => {
    const { app, stage, flag, open } = h.props;
    const { live, seen, pages } = h.queries;
    const variants = flagVariants(flag.state);
    const options = stepOptionsOf(
      AsyncResult.isSuccess(live) ? live.value : undefined,
      AsyncResult.isSuccess(seen) ? seen.value : undefined,
      AsyncResult.isSuccess(pages) ? pages.value : undefined,
    );
    // Goals are the app's own events and pages, not the platform's frustration signals.
    const goals = { ...options, events: options.events.filter((e) => !e.startsWith('$')) };
    const needs = needsOf(variants, model);
    const total = variants.reduce((sum, v) => sum + (model.split[v] ?? 0), 0);
    /** `first`: focus starts on the goal. */
    const form = (first: boolean) => [
      h.div.class('field').children(
        h.span.class('field-label').attr('aria-hidden', 'true').children('Goal'),
        StepSelect(h, {
          key: 'goal',
          label: 'Goal',
          placeholder: 'Pick a goal',
          value: model.goal ?? undefined,
          options: goals,
          first,
          onPick: (goal) => StartMessage.PickedGoal(goal === undefined ? {} : { goal }),
        }),
        h.p
          .class('field-hint')
          .children(
            'What counts as a conversion: this event, or a view of this page, after the flag answers.',
          ),
      ),
      h.fieldset.class('flag-split').children(
        h.legend.class('field-label').children('Split by weight'),
        variants.map((variant, i) =>
          h.label.key(variant).children(
            h.span
              .class('truncate')
              .children(
                h.span.class(flag.variants === undefined ? '' : 'mono').children(variantLabel(flag, variant)),
                i === 0 ? h.span.class('t-secondary').children(' · control') : null,
              ),
            h.input
              .class('ctl')
              .attrs({
                type: 'number',
                'data-size': 's',
                min: '0',
                max: '100',
                step: '5',
                'aria-label': `Weight of ${variantLabel(flag, variant)}`,
              })
              .value(String(model.split[variant] ?? 0))
              .on('input', ({ value }) => StartMessage.EditedWeight({ variant, value })),
            h.span
              .class('t-secondary tabular')
              .children(total === 0 ? '' : `${Math.round(((model.split[variant] ?? 0) / total) * 100)}%`),
          ),
        ),
      ),
      h.label.class('field').children(
        h.span.class('field-label').children('Users and sessions in it'),
        h.span.class('flex items-center gap-2').children(
          h.input
            .class('ctl w-20')
            .attrs({
              type: 'number',
              'data-size': 's',
              min: '1',
              max: '100',
              step: '5',
              'aria-label': 'Users and sessions in it, in percent',
            })
            .value(String(model.rollout))
            .on('input', ({ value }) => StartMessage.EditedRollout({ value })),
          h.span
            .class('t-secondary')
            .children(
              model.rollout >= 100
                ? '%'
                : `% · the rest get ${variantLabel(flag, variants[0] ?? 'false')} and aren’t counted`,
            ),
        ),
      ),
      needs.length === 0
        ? null
        : h.p
            .key('needs')
            .class('field-hint')
            .attr('role', 'status')
            .children(`${needsText(needs)}.`),
    ];
    return ReviewDialog(h, {
      key: 'start',
      open,
      title: `Start an experiment on ${flag.name}`,
      where: { app, stage },
      target: ['flag ', h.span.class('mono').children(flag.name)],
      description: `Who gets what is drawn again, and the flag turns on. Results count each user and session from the first time the flag answers them.`,
      confirmLabel: 'Start experiment',
      notReady: needs.length === 0 ? undefined : needsText(needs),
      running: h.isRunning(StartExperiment),
      error: model.error,
      onConfirm: StartMessage.Confirmed(),
      onClose: StartMessage.Closed(),
      // Production's is answered from Cancel; a preview's starts on its first field.
      body: stage === PROD_STAGE ? form(false) : () => form(true),
    });
  },
});
