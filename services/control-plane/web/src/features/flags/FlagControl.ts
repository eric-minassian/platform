/**
 * A flag on a stage as one control, in the list of flags: an on/off flag's switch and how much of the
 * stage it's rolled out to, or the variant everyone gets. What's waiting to be reviewed is tinted,
 * with what production serves until then under it.
 */
import { FlagSummary, flagVariants, UpdateFlagRequest } from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { absurd, Schema } from 'effect';
import { UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { ToastProvider } from 'effect/ui/kit';
import { WorkKey } from '../../shell/WorkKey.ts';
import { SelectField } from '../../ui/SelectField.ts';
import { askFor, changedOffer, controlId, flagAnswers, flagNow, refusedToast } from './changes.ts';
import { isOn, says, serving, share, splitText, switched, valueOf } from './settings.ts';

/** The shares a list offers; a flag's own is among them. Its page sets any other. */
const SHARES = [1, 5, 10, 25, 50, 75, 100];

const FlagControlMessage = UiSchema.TaggedEnum({
  Switched: {},
  PickedShare: { rollout: Schema.String },
  PickedVariant: { variant: Schema.String },
  ...flagAnswers,
});

export const FlagControl = Html.component({
  name: 'FlagControl',
  props: Schema.Struct({ app: AppName, stage: StageName, flag: FlagSummary }),
  model: Schema.Struct({
    /** A preview's change on its way: the control shows it at once. */
    asked: Schema.NullOr(UpdateFlagRequest),
  }),
  message: FlagControlMessage,
  reads: { work: { owner: WorkKey, optional: true } },
  restore: false,
}).make({
  init: () => ({ asked: null }),
  update: ($, message) => {
    const places = $.reads.work?.places;
    const { state: now } = flagNow($.props, places, $.model.asked);
    const ask = (change: UpdateFlagRequest) => {
      const { queued, sent } = askFor($.props, places, $.model.asked, change);
      if (queued !== undefined) return $.send(WorkKey, queued);
      return sent === undefined ? $.model : $.evolve({ asked: sent.asked }).run(sent.update);
    };
    switch (message._tag) {
      case 'Switched':
        return ask(switched(now, !isOn(now)));
      case 'PickedShare':
        return ask({ rollout: Number(message.rollout) });
      case 'PickedVariant':
        return ask(serving(now, message.variant));
      case 'Changed':
        return $.evolve({ asked: null }).send(WorkKey, changedOffer($.props, message));
      case 'Refused':
        return $.evolve({ asked: null }).send(ToastProvider, refusedToast($.props, message));
      default:
        return absurd<never>(message);
    }
  },
  view: (h, model) => {
    const { stage, flag } = h.props;
    if (!flag.declared)
      return h.span
        .class('flag-none')
        .attr('title', 'The live deployment doesn’t declare it, so nothing reads it. Its rules are kept.')
        .children('Not declared');
    if (flag.state.experiment !== undefined)
      return h.div
        .class('flag-cell')
        .children(
          h.span.class('flag-held').children('In an experiment'),
          h.span.class('flag-was').children(splitText(flag.state)),
        );
    const { queued, state: now } = flagNow(h.props, h.reads.work?.places, model.asked);
    const on = isOn(now);
    return h.div.class('flag-cell').children(
      h.div
        .class('flag-ctl')
        .id(controlId(stage, flag.name))
        .attrs({
          'data-row-controls': '',
          'data-queued': queued === undefined ? undefined : '',
          'aria-busy': model.asked === null ? undefined : 'true',
        })
        .children(
          now.variants === undefined
            ? h.button
                .key('switch')
                .class('toggle')
                .attrs({
                  type: 'button',
                  role: 'switch',
                  'aria-checked': on ? 'true' : 'false',
                  'aria-label': `${flag.name} on ${stage}`,
                })
                .on('click', FlagControlMessage.Switched())
            : SelectField(h, {
                key: 'variant',
                props: {
                  label: `${flag.name} on ${stage}`,
                  size: 's',
                  value: valueOf(now),
                  options: flagVariants(now).map((variant) => ({ value: variant, label: variant })),
                },
                onEmit: { Picked: ({ value }) => FlagControlMessage.PickedVariant({ variant: value }) },
              }),
          now.variants !== undefined
            ? // One control sets it for everyone; a part of the stage is set on its page.
              on && now.rollout > 0 && now.rollout < 100
              ? h.span
                  .key('part')
                  .class('flag-off')
                  .children(`for ${share(now.rollout)}`)
              : null
            : on
              ? SelectField(h, {
                  key: 'rollout',
                  props: {
                    label: `Rollout of ${flag.name} on ${stage}`,
                    size: 's',
                    value: String(now.rollout),
                    options: [...new Set([...SHARES, now.rollout])]
                      .toSorted((a, b) => a - b)
                      .map((rollout) => ({
                        value: String(rollout),
                        label: rollout >= 100 ? 'Everyone' : rollout <= 0 ? 'Nobody' : share(rollout),
                      })),
                  },
                  onEmit: { Picked: ({ value }) => FlagControlMessage.PickedShare({ rollout: value }) },
                })
              : h.span.key('off').class('flag-off').children('Off'),
        ),
      queued === undefined
        ? null
        : h.span
            .class('flag-was')
            .children(says(flag.state) === says(now) ? 'pinned users changed' : `was ${says(flag.state)}`),
    );
  },
});
