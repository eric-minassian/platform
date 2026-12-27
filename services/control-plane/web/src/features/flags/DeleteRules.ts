/** Deletes the rules kept of a flag the live deployment no longer declares, once reviewed. */
import { FlagSummary } from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Schema } from 'effect';
import { Command, UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { ToastProvider } from 'effect/ui/kit';
import { failureMessage } from '#domain/errors';
import { Diff } from '../../ui/Diff.ts';
import { Button } from '../../ui/parts.ts';
import { ReviewDialog } from '../../ui/Review.ts';
import { RemoveFlag } from './commands.ts';
import { says } from './settings.ts';

const DeleteMessage = UiSchema.TaggedEnum({
  Clicked: {},
  Closed: {},
  Confirmed: {},
  Deleted: {},
  Failed: { reason: Schema.String },
});

export const DeleteRulesEvents = UiSchema.TaggedEnum({ Deleted: {} });

export const DeleteRules = Html.component({
  name: 'DeleteFlagRules',
  props: Schema.Struct({ app: AppName, stage: StageName, flag: FlagSummary }),
  model: Schema.Struct({ asking: Schema.Boolean, error: Schema.NullOr(Schema.String) }),
  message: DeleteMessage,
  events: DeleteRulesEvents,
  restore: () => ({ asking: false, error: null }),
}).make({
  init: () => ({ asking: false, error: null }),
  update: ($, message) => {
    const { app, stage, flag } = $.props;
    return DeleteMessage.match(message, {
      Clicked: () => $.evolve({ asking: true, error: null }),
      Closed: () => $.evolve({ asking: false, error: null }),
      Confirmed: () =>
        $.evolve({ error: null }).run(
          RemoveFlag.make({ app, stage, flag: flag.name }).pipe(
            Command.match({
              onSuccess: () => DeleteMessage.Deleted(),
              onFailure: (failure) => DeleteMessage.Failed({ reason: failureMessage(failure) }),
            }),
          ),
        ),
      Deleted: () =>
        $.evolve({ asking: false })
          .send(ToastProvider, {
            _tag: 'RequestedAdd',
            toast: {
              id: `flag-deleted:${stage}:${flag.name}`,
              title: `Deleted the rules of ${flag.name} on ${stage}`,
              type: 'success',
            },
          })
          .emit(DeleteRulesEvents.Deleted()),
      Failed: ({ reason }) => $.evolve({ error: reason }),
    });
  },
  view: (h, model) => {
    const { app, stage, flag } = h.props;
    const pins = Object.keys(flag.state.users ?? {});
    return h.span.class('contents').children(
      Button(h, { size: 's', icon: 'trash' }).on('click', DeleteMessage.Clicked()).children('Delete rules…'),
      ReviewDialog(h, {
        key: 'confirm',
        open: model.asking,
        title: `Delete the rules of ${flag.name}`,
        where: { app, stage },
        target: ['flag ', h.span.class('mono').children(flag.name)],
        description: 'Nothing reads it now. If it’s declared again, it starts off, with new rules.',
        body: [
          Diff(h, {
            head: flag.name,
            icon: 'flag',
            lines: [
              {
                kind: 'removed',
                field: flag.variants === undefined ? 'rollout' : 'value',
                value: says(flag.state),
              },
              ...(pins.length === 0
                ? []
                : [{ kind: 'removed' as const, field: 'pinned', value: pins.join(', ') }]),
            ],
          }),
        ],
        confirmLabel: 'Delete rules',
        danger: true,
        running: h.isRunning(RemoveFlag),
        error: model.error,
        onConfirm: DeleteMessage.Confirmed(),
        onClose: DeleteMessage.Closed(),
      }),
    );
  },
});
