/**
 * "Roll prod back to 8c9jqmph?": the question before pointing a stage back at
 * an older deployment's build, and the rollback once a person agrees. It stays
 * open while the rollback runs and if it fails; a success says so in a toast.
 * The owner keeps whether it's open.
 */
import { DeploymentRecord } from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { absurd, Schema } from 'effect';
import { Command, UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { ToastProvider } from 'effect/ui/kit';
import { failureMessage } from '#domain/errors';
import { ConfirmDialog } from '../../ui/Confirm.ts';
import { RollbackStage } from './commands.ts';
import { deploymentName } from './parts.ts';

const RollbackMessage = UiSchema.TaggedEnum({
  ClickedConfirm: {},
  RequestedClose: {},
  SucceededRollback: {},
  FailedRollback: { reason: Schema.String },
});

export const RollbackEvents = UiSchema.TaggedEnum({ Closed: {} });

export const RollbackDialog = Html.component({
  name: 'RollbackDialog',
  props: Schema.Struct({
    app: AppName,
    stage: StageName,
    deployment: DeploymentRecord,
    open: Schema.Boolean,
    /** The id of the menu trigger it was opened from, which gets focus back. */
    returnTo: Schema.optional(Schema.String),
  }),
  model: Schema.Struct({ error: Schema.NullOr(Schema.String) }),
  message: RollbackMessage,
  events: RollbackEvents,
  restore: () => ({ error: null }),
}).make({
  init: () => ({ error: null }),
  update: ($, message) => {
    const { app, stage, deployment } = $.props;
    switch (message._tag) {
      case 'ClickedConfirm':
        return $.evolve({ error: null }).run(
          RollbackStage.make({ app, stage, deploymentId: deployment.id }).pipe(
            Command.match({
              onSuccess: () => RollbackMessage.SucceededRollback(),
              onFailure: (failure) => RollbackMessage.FailedRollback({ reason: failureMessage(failure) }),
            }),
          ),
        );
      case 'SucceededRollback':
        return $.emit(RollbackEvents.Closed()).send(ToastProvider, {
          _tag: 'RequestedAdd',
          toast: {
            id: `rollback:${app}:${stage}`,
            title: `${stage} now runs ${deploymentName(deployment)}`,
            type: 'success',
          },
        });
      case 'FailedRollback':
        return $.evolve({ error: message.reason });
      case 'RequestedClose':
        return $.evolve({ error: null }).emit(RollbackEvents.Closed());
      default:
        return absurd<never>(message);
    }
  },
  view: (h, model) => {
    const { stage, deployment: d } = h.props;
    return ConfirmDialog(h, {
      key: 'rollback',
      open: h.props.open,
      title: `Roll ${stage} back to ${deploymentName(d)}?`,
      description: `${stage} goes back to serving this deployment's build${d.message ? ` (${d.message.split('\n')[0]})` : ''}, without a new build.`,
      confirmLabel: `Roll back to ${deploymentName(d)}`,
      running: h.isRunning(RollbackStage),
      error: model.error,
      returnTo: h.props.returnTo,
      onConfirm: RollbackMessage.ClickedConfirm(),
      onClose: RollbackMessage.RequestedClose(),
    });
  },
});
