/**
 * Starting an experiment on a flag: a goal (one of the app's own events, or a
 * view of one of its pages), a split by weight between its variants, and the
 * share of users and sessions in it. A new salt reshuffles who gets what and
 * the flag turns on, so starting it takes a person (`data-agent-confirm`).
 */
import { AnalyticsStep, FlagSummary } from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, UiSchema } from 'effect/ui';
import { Html, HtmlCommand } from 'effect/ui/html';
import { Dialog, ToastProvider } from 'effect/ui/kit';
import { failureMessage } from '#domain/errors';
import { resolutionOf } from '#domain/view';
import { GetBreakdown } from '../../queries/analytics.ts';
import { GetAppSummary } from '../../queries/apps.ts';
import { GetDeployment } from '../../queries/deployments.ts';
import { ListEvents } from '../../queries/events.ts';
import { windowArgs } from '../../queries/window.ts';
import { Flash } from '../../ui/parts.ts';
import { StepSelect, stepOptionsOf } from '../events/steps.ts';
import { StartExperiment } from './commands.ts';
import { variantsOf } from './parts.ts';

const TimeSearchSchema = Schema.Struct({
  range: Schema.optional(Schema.String),
  from: Schema.optional(Schema.Finite),
  to: Schema.optional(Schema.Finite),
});

/** The fields Enter sends focus to when the form is missing what they hold. */
const WeightInput = Html.ref('ExperimentWeight', 'input');
const RolloutInput = Html.ref('ExperimentRollout', 'input');

/**
 * What a start still needs, in the form's order: the field to focus for each, and how the footer
 * says it. Empty once it can start.
 */
const needsOf = (
  variants: ReadonlyArray<string>,
  model: {
    readonly goal: AnalyticsStep | null;
    readonly split: Readonly<Record<string, number>>;
    readonly rollout: number;
  },
): ReadonlyArray<{
  readonly field: 'goal' | 'rollout' | { readonly weight: string };
  readonly text: string;
}> => {
  const control = variants[0]!;
  const others = variants.slice(1);
  return [
    model.goal === null ? { field: 'goal' as const, text: 'a goal' } : undefined,
    (model.split[control] ?? 0) > 0
      ? undefined
      : { field: { weight: control }, text: 'a weight on the control' },
    others.some((v) => (model.split[v] ?? 0) > 0)
      ? undefined
      : { field: { weight: others[0] ?? control }, text: 'a weight on another variant' },
    model.rollout > 0 ? undefined : { field: 'rollout' as const, text: 'a share in the experiment' },
  ].filter((n) => n !== undefined);
};

/** `Needs a goal and a weight on the control.` */
const needsText = (needs: ReadonlyArray<{ readonly text: string }>) => {
  const words = needs.map((n) => n.text);
  return `Needs ${words.slice(0, -1).join(', ')}${words.length > 1 ? ' and ' : ''}${words.at(-1) ?? ''}.`;
};

/** A number field's value, clamped; a field emptied while typing keeps the last good number. */
const numberOf = (value: string, min: number, max: number, last: number) => {
  const n = Number(value);
  return value.trim() === '' || !Number.isFinite(n) ? last : Math.max(min, Math.min(max, n));
};

const StartMessage = UiSchema.TaggedEnum({
  PickedGoal: { goal: Schema.optional(AnalyticsStep) },
  EditedWeight: { variant: Schema.String, value: Schema.String },
  EditedRollout: { value: Schema.String },
  Submitted: {},
  RequestedClose: {},
  Succeeded: { id: Schema.String },
  Failed: { reason: Schema.String },
  Exited: {},
});

/** `Exited`: closed, its exit ended, so the owner can let it go (with the reads it holds). */
export const StartEvents = UiSchema.TaggedEnum({
  Closed: {},
  Started: { id: Schema.String },
  Exited: {},
});

export const StartExperimentDialog = Html.component({
  name: 'StartExperimentDialog',
  props: Schema.Struct({
    app: AppName,
    stage: StageName,
    flag: FlagSummary,
    time: TimeSearchSchema,
    /** The owner keeps it while it closes, so it fades out as it came in. */
    open: Schema.Boolean,
  }),
  model: Schema.Struct({
    goal: Schema.NullOr(AnalyticsStep),
    split: Schema.Record(Schema.String, Schema.Finite),
    rollout: Schema.Finite,
    /** The start is in flight: another submit issues nothing. */
    starting: Schema.Boolean,
    error: Schema.NullOr(Schema.String),
    /** Bumped to move focus to the goal (`SelectField.focus`); null asks nothing. */
    focusGoal: Schema.NullOr(Schema.Finite),
  }),
  message: StartMessage,
  events: StartEvents,
  restore: false,
  // The goals it offers: the live manifest's events, the ones seen, and the busiest pages (the
  // Events and Analytics pages' reads, with the same args).
  queries: {
    summary: { query: GetAppSummary, args: ({ props }) => ({ app: props.app }) },
    live: {
      query: GetDeployment,
      args: ({ props, queries }) => {
        if (!AsyncResult.isSuccess(queries.summary)) return undefined;
        const id = queries.summary.value.stages.find((s) => s.stage === props.stage)?.currentDeployment;
        return id === undefined ? undefined : { id };
      },
    },
    seen: {
      query: ListEvents,
      args: ({ props }) => ({
        app: props.app,
        stage: props.stage,
        window: windowArgs(props.time, 0),
        res: resolutionOf(props.time),
      }),
    },
    pages: {
      query: GetBreakdown,
      args: ({ props }) => ({
        app: props.app,
        stage: props.stage,
        window: windowArgs(props.time, 0),
        by: 'page' as const,
      }),
    },
  },
}).make({
  init: ($) => {
    const variants = variantsOf($.props.flag);
    const equal = Math.round(100 / variants.length);
    return {
      goal: null,
      split: Object.fromEntries(variants.map((v) => [v, equal])),
      rollout: 100,
      starting: false,
      error: null,
      focusGoal: null,
    };
  },
  update: ($, message) => {
    const { app, stage, flag } = $.props;
    const variants = variantsOf(flag);
    const m = $.model;
    return StartMessage.match(message, {
      PickedGoal: (msg) => $.evolve({ goal: msg.goal ?? null }),
      EditedWeight: (msg) =>
        $.evolve({
          split: (split) => ({
            ...split,
            [msg.variant]: numberOf(msg.value, 0, 100, split[msg.variant] ?? 0),
          }),
        }),
      EditedRollout: (msg) => $.evolve({ rollout: (r) => numberOf(msg.value, 0, 100, r) }),
      Submitted: () => {
        if (m.starting) return $.model;
        // Not ready: focus goes to the first field it needs, as the footer says.
        const first = needsOf(variants, m)[0];
        if (first !== undefined) {
          return first.field === 'goal'
            ? $.evolve({ focusGoal: (n) => (n ?? 0) + 1 })
            : $.run(
                HtmlCommand.Focus.make({
                  ref: first.field === 'rollout' ? RolloutInput : WeightInput.at(first.field.weight),
                }).pipe(Command.asNoop),
              );
        }
        if (m.goal === null) return $.model;
        const equal = Math.round(100 / variants.length);
        const uneven = variants.some((v) => m.split[v] !== equal);
        return $.evolve({ starting: true, error: null }).run(
          StartExperiment.make({
            app,
            stage,
            flag: flag.name,
            request: { goal: m.goal, rollout: m.rollout, ...(uneven ? { split: m.split } : {}) },
          }).pipe(
            Command.match({
              onSuccess: (x) => StartMessage.Succeeded({ id: x.id }),
              onFailure: (failure) => StartMessage.Failed({ reason: failureMessage(failure) }),
            }),
            // Started once the experiments are read anew: its card is there to take focus.
            Command.afterRefetch('5 seconds'),
          ),
        );
      },
      RequestedClose: () => (m.starting ? $.model : $.emit(StartEvents.Closed())),
      Succeeded: (msg) =>
        $.evolve({ starting: false })
          .send(ToastProvider, {
            _tag: 'RequestedAdd',
            toast: {
              id: `experiment:${msg.id}`,
              title: `Started an experiment on ${flag.name}`,
              type: 'success',
            },
          })
          .emit(StartEvents.Started({ id: msg.id })),
      Failed: (msg) => $.evolve({ starting: false, error: msg.reason }),
      Exited: () => $.emit(StartEvents.Exited()),
    });
  },
  view: (h, model) => {
    const { flag, stage } = h.props;
    const variants = variantsOf(flag);
    const running = model.starting;
    const options = stepOptionsOf(
      AsyncResult.isSuccess(h.queries.live) ? h.queries.live.value : undefined,
      AsyncResult.isSuccess(h.queries.seen) ? h.queries.seen.value : undefined,
      AsyncResult.isSuccess(h.queries.pages) ? h.queries.pages.value : undefined,
    );
    // Goals are the app's own events and pages, not the platform's frustration signals.
    const goals = { ...options, events: options.events.filter((e) => !e.startsWith('$')) };
    const needs = needsOf(variants, model);
    const ok = needs.length === 0;
    const needsId = h.id('needs');
    return Dialog(h, {
      props: { open: h.props.open },
      onEmit: {
        RequestedOpen: () => undefined,
        // Escape and Cancel close it, unless it's starting.
        RequestedClose: () => (running ? undefined : StartMessage.RequestedClose()),
        Settled: ({ open }) => (open ? undefined : StartMessage.Exited()),
      },
      view: (dialog) =>
        h.div.class('contents').children(
          dialog.portal(h.div)?.children(
            dialog.backdrop(h.div.class('dlg-backdrop')),
            dialog.viewport(h.div.class('dlg-viewport')).children(
              dialog.popup(h.div.class('dlg')).children(
                // The dialog checks its own fields: a browser's check would refuse 100% (its step
                // counts from min) and say so in its own bubble.
                h.form
                  .attr('novalidate', '')
                  .on('submit', StartMessage.Submitted())
                  .children(
                    h.div
                      .class('dlg-header')
                      .children(
                        dialog
                          .title(h.h2.class('dlg-title'))
                          .children('Start an experiment on ', h.span.class('mono').children(flag.name)),
                      ),
                    h.div.class('dlg-body grid gap-5').children(
                      dialog
                        .description(h.p.class('t-secondary text-pretty'))
                        .children(
                          `A new salt reshuffles who gets what on ${stage}, and the flag turns on. Results count each user and session from its first exposure.`,
                        ),
                      h.div.class('field').children(
                        h.span.class('field-label').attr('aria-hidden', 'true').children('Goal'),
                        StepSelect(h, {
                          key: 'goal',
                          label: 'Goal',
                          value: model.goal ?? undefined,
                          options: goals,
                          focus: model.focusGoal,
                          onPick: (goal) => StartMessage.PickedGoal(goal === undefined ? {} : { goal }),
                        }),
                        h.p
                          .class('field-hint')
                          .children(
                            "A conversion is this event, or a view of this page, after a user's or session's first exposure.",
                          ),
                      ),
                      h.fieldset.class('grid gap-2').children(
                        h.legend.class('field-label mb-1').children('Split'),
                        h.div.class('grid grid-cols-2 gap-3').children(
                          variants.map((v, i) =>
                            // A phone's half of the dialog can't hold "false · control" beside its
                            // field: the name goes over it there.
                            h.label
                              .key(v)
                              .class('grid gap-1 t-small sm:flex sm:items-center sm:gap-2')
                              .children(
                                h.span
                                  .class('mono truncate sm:w-36')
                                  .children(
                                    v,
                                    i === 0
                                      ? h.span
                                          .class('t-secondary font-[var(--font-ui)]')
                                          .children(' · control')
                                      : null,
                                  ),
                                h.input
                                  .ref(WeightInput.at(v))
                                  .class('ctl w-full sm:w-28')
                                  .attrs({
                                    type: 'number',
                                    min: '0',
                                    max: '100',
                                    step: '5',
                                    'aria-label': `Weight of ${v}`,
                                  })
                                  .value(String(model.split[v] ?? 0))
                                  .on('input', ({ value }) =>
                                    StartMessage.EditedWeight({ variant: v, value }),
                                  ),
                              ),
                          ),
                        ),
                        h.p
                          .class('field-hint')
                          .children('Weights, relative to each other; the control needs one.'),
                      ),
                      h.label.class('field').children(
                        h.span.class('field-label').children('In the experiment'),
                        h.span.class('flex items-center gap-2').children(
                          h.input
                            .ref(RolloutInput)
                            .class('ctl w-28')
                            .attrs({
                              type: 'number',
                              min: '1',
                              max: '100',
                              step: '5',
                              'aria-label': 'In the experiment',
                            })
                            .value(String(model.rollout))
                            .on('input', ({ value }) => StartMessage.EditedRollout({ value })),
                          h.span.class('t-secondary').children('%'),
                        ),
                        h.span
                          .class('field-hint')
                          .children(
                            'Share of users and sessions; the rest get ',
                            h.code.class('mono').children(variants[0] ?? 'false'),
                            '.',
                          ),
                      ),
                      model.error === null
                        ? null
                        : Flash(h, { tone: 'bad', alert: true, children: [model.error] }),
                    ),
                    h.div.class('dlg-footer').children(
                      // What Start waits for, said beside it rather than left to a dead button.
                      ok || running
                        ? null
                        : h.p.id(needsId).class('dlg-footer-note').children(needsText(needs)),
                      dialog
                        .close(
                          h.button
                            .class('btn')
                            .attrs({ type: 'button', 'aria-disabled': running ? 'true' : undefined }),
                        )
                        .children('Cancel'),
                      // An agent can fill this in, but starting it takes a person.
                      h.button
                        .class('btn')
                        .attrs({
                          type: 'submit',
                          'data-variant': 'primary',
                          'data-agent-confirm': 'Start experiment',
                          'aria-disabled': !ok || running ? 'true' : undefined,
                          'aria-busy': running ? 'true' : undefined,
                          'aria-describedby': ok || running ? undefined : needsId,
                        })
                        .children(running ? 'Starting…' : 'Start experiment'),
                    ),
                  ),
              ),
            ),
          ) ?? null,
        ),
    });
  },
});
