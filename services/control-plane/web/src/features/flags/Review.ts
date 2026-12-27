/**
 * Production's queued flag changes: the bar that says what's waiting, on the list and on every flag's
 * page, and the one review they're all made from, each flag's rules before and after.
 */
import { FlagState, FlagSummary, PROD_STAGE, UpdateFlagRequest } from '@ericminassian/platform-core';
import { AppName } from '@ericminassian/platform-core/platform-api';
import { absurd, Schema } from 'effect';
import { Command, UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { ToastProvider } from 'effect/ui/kit';
import { inSentence } from '#domain/format';
import { placeOf } from '../../shell/queued.ts';
import { WorkKey, WorkMessage } from '../../shell/WorkKey.ts';
import { ChangeBar } from '../../ui/ChangeBar.ts';
import { Diff } from '../../ui/Diff.ts';
import { ReviewDialog } from '../../ui/Review.ts';
import { controlId, flagsQueued, FocusFlag, PROD, queuedFor } from './changes.ts';
import { UpdateFlags } from './commands.ts';
import { changed, diffLines, doneText, says, titleOf } from './settings.ts';

const Waiting = Schema.Struct({ flag: Schema.String, state: FlagState, change: UpdateFlagRequest });
type Waiting = typeof Waiting.Type;

const waitingIn = (
  flags: ReadonlyArray<FlagSummary>,
  queued: ReturnType<typeof flagsQueued>,
): ReadonlyArray<Waiting> =>
  flags.flatMap((flag) => {
    const change = queuedFor(flag, queued);
    return change === undefined ? [] : [{ flag: flag.name, state: flag.state, change }];
  });

const FlagReviewMessage = UiSchema.TaggedEnum({
  ClickedReview: {},
  ClickedDiscard: {},
  ClosedReview: {},
  Confirmed: {},
  Made: {
    done: Schema.Array(Schema.String),
    failed: Schema.NullOr(Schema.Struct({ flag: Schema.String, reason: Schema.String })),
  },
});

export const FlagReview = Html.component({
  name: 'FlagReview',
  props: Schema.Struct({
    app: AppName,
    /** Production's flags. */
    flags: Schema.Array(FlagSummary),
  }),
  model: Schema.Struct({
    open: Schema.Boolean,
    /** What was reviewed: the dialog keeps saying it while it's made, and as it closes. */
    reviewed: Schema.Array(Waiting),
    error: Schema.NullOr(Schema.String),
  }),
  message: FlagReviewMessage,
  reads: { work: { owner: WorkKey, optional: true } },
  restore: false,
}).make({
  init: () => ({ open: false, reviewed: [], error: null }),
  update: ($, message) => {
    const { app, flags } = $.props;
    const waiting = waitingIn(flags, flagsQueued($.reads.work?.places, app));
    const drop = (names: ReadonlyArray<string>) =>
      WorkMessage.DroppedFlags({ place: placeOf(app, PROD_STAGE), flags: names });
    const focus = (name: string | undefined) =>
      FocusFlag.make({ id: controlId(PROD_STAGE, name ?? '') }).pipe(Command.asNoop);
    switch (message._tag) {
      case 'ClickedReview':
        return $.evolve({ open: true, reviewed: waiting, error: null });
      case 'ClosedReview':
        return $.evolve({ open: false, reviewed: waiting.length === 0 ? $.model.reviewed : waiting });
      case 'ClickedDiscard':
        return $.run(focus(waiting[0]?.flag)).send(WorkKey, drop(waiting.map(({ flag }) => flag)));
      case 'Confirmed':
        return waiting.length === 0
          ? $.model
          : $.evolve({ reviewed: waiting, error: null }).run(
              UpdateFlags.make({
                app,
                stage: PROD,
                changes: waiting.map(({ flag, change }) => ({ flag, change })),
              }).pipe(
                Command.map(({ done, failed }) => FlagReviewMessage.Made({ done, failed })),
                // Once the flags are read anew, so no control shows what it was in between.
                Command.afterRefetch('5 seconds'),
              ),
            );
      case 'Made': {
        const { done, failed } = message;
        const { reviewed } = $.model;
        const [only] = reviewed;
        const made = $.send(WorkKey, drop(done));
        if (failed !== null)
          return made.evolve({
            reviewed: reviewed.filter(({ flag }) => !done.includes(flag)),
            // The dialog names the one flag it's about; of several, the one that failed and what went before
            // it.
            error:
              done.length > 0
                ? `Changed ${inSentence(done)}, but not ${failed.flag}: ${failed.reason}`
                : reviewed.length > 1
                  ? `${failed.flag}: ${failed.reason}`
                  : failed.reason,
          });
        return made
          .evolve({ open: false })
          .run(focus(only?.flag))
          .send(ToastProvider, {
            _tag: 'RequestedAdd',
            toast: {
              id: `flags-changed:${app}`,
              title:
                reviewed.length === 1 && only !== undefined
                  ? doneText(only.flag, PROD_STAGE, only.state, only.change)
                  : `Changed ${done.length} flags on ${PROD_STAGE}`,
              type: 'success',
            },
          });
      }
      default:
        return absurd<never>(message);
    }
  },
  view: (h, model) => {
    const { app, flags } = h.props;
    const waiting = waitingIn(flags, flagsQueued(h.reads.work?.places, app));
    const running = h.isRunning(UpdateFlags);
    // Someone else made the same changes while the review was open: there's nothing left of it.
    const over = waiting.length === 0;
    const reviewed = model.open && !running && !over ? waiting : model.reviewed;
    const [only] = reviewed;
    const one = reviewed.length === 1 && only !== undefined;
    return h.div.class('contents').children(
      ChangeBar(h, {
        count: waiting.length,
        stage: PROD_STAGE,
        what: h.span.children(
          waiting.map(({ flag, state, change }, i) =>
            h.span
              .key(flag)
              .children(
                i === 0 ? null : ' · ',
                h.span.class('mono').children(flag),
                says(state) === says(changed(state, change))
                  ? ' pinned users'
                  : ` ${says(changed(state, change))}`,
              ),
          ),
        ),
        onReview: FlagReviewMessage.ClickedReview(),
        onDiscard: FlagReviewMessage.ClickedDiscard(),
      }),
      ReviewDialog(h, {
        key: 'review',
        open: model.open,
        title: one ? titleOf(only.flag, only.state, only.change) : `Change ${reviewed.length} flags`,
        where: { app, stage: PROD },
        target: one ? ['flag ', h.span.class('mono').children(only.flag)] : ['flags'],
        body: reviewed.map(({ flag, state, change }) =>
          Diff(h, { head: flag, icon: 'flag', lines: diffLines(state, change) }).key(flag),
        ),
        confirmLabel: one ? 'Apply' : `Apply ${reviewed.length} changes`,
        running,
        error: model.error,
        notReady: over && model.open && !running ? 'These are served already' : undefined,
        onConfirm: FlagReviewMessage.Confirmed(),
        onClose: FlagReviewMessage.ClosedReview(),
      }),
    );
  },
});
