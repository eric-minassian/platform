/**
 * Sets a secret a stage is missing from a page that isn't about secrets (two stages compared): its
 * value, typed in the review itself. Saved, it reports to the page, which closes it.
 */
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Option, Redacted, Schema } from 'effect';
import { Command, UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { failureMessage } from '#domain/errors';
import { PutSecret } from '../../queries/secrets.ts';
import { ReviewDialog } from '../../ui/Review.ts';
import { EMPTY_VALUE, SecretValue, SetSecretValidation, ValueField } from './fields.ts';

const SecretDialogMessage = UiSchema.TaggedEnum({
  EditedValue: { value: SecretValue },
  ToggledShown: {},
  Confirmed: {},
  Closed: {},
  Saved: {},
  FailedSave: { reason: Schema.String },
});

export const SecretDialogEvents = UiSchema.TaggedEnum({ Saved: {}, Closed: {} });

export const SecretDialog = Html.component({
  name: 'SecretDialog',
  props: Schema.Struct({
    /** Closed, it stays drawn while it fades out. */
    open: Schema.Boolean,
    app: AppName,
    stage: StageName,
    name: Schema.String,
    /** The id of the button it was opened from, which gets focus back. */
    returnTo: Schema.optional(Schema.String),
  }),
  model: Schema.Struct({
    form: SetSecretValidation.State,
    shown: Schema.Boolean,
    error: Schema.NullOr(Schema.String),
  }),
  message: SecretDialogMessage,
  events: SecretDialogEvents,
  // A value typed isn't kept past the page it was typed on.
  restore: false,
}).make({
  init: () => ({ form: SetSecretValidation.init({ value: EMPTY_VALUE }), shown: false, error: null }),
  update: {
    EditedValue: ($, { value }) =>
      $.evolve({ form: SetSecretValidation.change('value', value), error: null }),
    ToggledShown: ($) => $.evolve({ shown: !$.model.shown }),
    Confirmed: ($) => {
      const { app, stage, name } = $.props;
      return Option.match(SetSecretValidation.validate($.model.form).value, {
        onNone: () => $.evolve({ form: () => SetSecretValidation.submit($.model.form) }),
        onSome: ({ value }) =>
          Redacted.value(value) === ''
            ? $.model
            : $.evolve({ error: null }).run(
                PutSecret.make({ app, stage, name, scope: 'stage', value }).pipe(
                  Command.match({
                    onSuccess: () => SecretDialogMessage.Saved(),
                    onFailure: (failure) =>
                      SecretDialogMessage.FailedSave({ reason: failureMessage(failure) }),
                  }),
                ),
              ),
      });
    },
    Closed: ($) => $.emit(SecretDialogEvents.Closed()),
    // The value clears, so nothing holds it while the dialog closes.
    Saved: ($) =>
      $.evolve({ form: SetSecretValidation.init({ value: EMPTY_VALUE }) }).emit(SecretDialogEvents.Saved()),
    FailedSave: ($, { reason }) => $.evolve({ error: reason }),
  },
  view: (h, model) => {
    const { app, name, stage, open, returnTo } = h.props;
    const { value } = SetSecretValidation.validate(model.form).fields;
    const running = h.isRunning(PutSecret);
    const wrong = value._tag === 'Invalid' ? value.errors[0] : undefined;
    return ReviewDialog(h, {
      key: 'dialog',
      open,
      title: `Set ${name} on ${stage}`,
      where: { app, stage },
      target: ['secret ', h.span.class('mono').children(name)],
      description:
        'Write-only: the value is never shown again. Running code picks it up within about 5 minutes.',
      body: (first) => [
        ValueField(h, {
          id: h.id('value'),
          label: ['Value'],
          placeholder: 'Paste the value',
          value: value.value,
          shown: model.shown,
          error: wrong,
          disabled: running,
          first,
          onInput: (v) => SecretDialogMessage.EditedValue({ value: v }),
          onToggle: SecretDialogMessage.ToggledShown(),
        }),
      ],
      notReady: Redacted.value(value.value) === '' ? 'Paste the value first' : wrong,
      confirmLabel: 'Set secret',
      running,
      error: model.error,
      returnTo,
      onConfirm: SecretDialogMessage.Confirmed(),
      onClose: SecretDialogMessage.Closed(),
    });
  },
});
