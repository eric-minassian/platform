/**
 * Sets a declared secret nobody has set, or replaces a value: the name (and
 * a replaced value's scope) come preset. It stays open while it saves and if
 * the save fails, saying why; saved, it reports to the page, which closes it.
 */
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Option, Redacted, Schema } from 'effect';
import { Command, UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { failureMessage } from '#domain/errors';
import { PutSecret, SecretScope } from '../../queries/secrets.ts';
import { FormDialog } from '../../ui/FormDialog.ts';
import { EMPTY_VALUE, ScopeChoice, SecretValue, SetSecretValidation, ValueField } from './fields.ts';

const SecretDialogMessage = UiSchema.TaggedEnum({
  EditedValue: { value: SecretValue },
  ToggledShown: {},
  PickedScope: { scope: SecretScope },
  SubmittedForm: {},
  ClosedDialog: {},
  SavedSecret: { scope: SecretScope },
  FailedSave: { reason: Schema.String },
});

export const SecretDialogEvents = UiSchema.TaggedEnum({
  Saved: { name: Schema.String, scope: SecretScope },
  Closed: {},
});

export const SecretDialog = Html.component({
  name: 'SecretDialog',
  props: Schema.Struct({
    /** Closed, it stays drawn while it fades out. */
    open: Schema.Boolean,
    app: AppName,
    stage: StageName,
    name: Schema.String,
    scope: SecretScope,
    /** Replacing a value that's set: its scope stays. */
    replacing: Schema.Boolean,
    /** The id of the menu button it was opened from, which gets focus back. */
    returnTo: Schema.optional(Schema.String),
  }),
  model: Schema.Struct({
    form: SetSecretValidation.State,
    scope: SecretScope,
    shown: Schema.Boolean,
    error: Schema.NullOr(Schema.String),
  }),
  message: SecretDialogMessage,
  events: SecretDialogEvents,
}).make({
  init: ($) => ({
    form: SetSecretValidation.init({ value: EMPTY_VALUE }),
    scope: $.props.scope,
    shown: false,
    error: null,
  }),
  update: {
    EditedValue: ($, { value }) => $.evolve({ form: SetSecretValidation.change('value', value) }),
    ToggledShown: ($) => $.evolve({ shown: !$.model.shown }),
    PickedScope: ($, { scope }) => $.evolve({ scope }),
    SubmittedForm: ($) => {
      const { app, stage, name } = $.props;
      const scope = $.props.replacing ? $.props.scope : $.model.scope;
      return Option.match(SetSecretValidation.validate($.model.form).value, {
        onNone: () => $.evolve({ form: () => SetSecretValidation.submit($.model.form) }),
        onSome: ({ value }) =>
          Redacted.value(value) === ''
            ? $.model
            : $.evolve({ error: null }).run(
                PutSecret.make({ app, stage, name, scope, value }).pipe(
                  Command.match({
                    onSuccess: () => SecretDialogMessage.SavedSecret({ scope }),
                    onFailure: (failure) =>
                      SecretDialogMessage.FailedSave({ reason: failureMessage(failure) }),
                  }),
                ),
              ),
      });
    },
    ClosedDialog: ($) => $.emit(SecretDialogEvents.Closed()),
    // The value clears, so nothing holds it while the dialog closes.
    SavedSecret: ($, { scope }) =>
      $.evolve({ form: SetSecretValidation.init({ value: EMPTY_VALUE }) }).emit(
        SecretDialogEvents.Saved({ name: $.props.name, scope }),
      ),
    FailedSave: ($, { reason }) => $.evolve({ error: reason }),
  },
  view: (h, model) => {
    const { name, stage, replacing } = h.props;
    const { fields } = SetSecretValidation.validate(model.form);
    const running = h.isRunning(PutSecret);
    const value = fields.value;
    const scope = replacing ? h.props.scope : model.scope;
    return FormDialog(h, {
      key: 'dialog',
      open: h.props.open,
      title: `${replacing ? 'Replace' : 'Set'} ${name}`,
      description: `${replacing ? `Applies to ${scope === 'shared' ? 'all stages' : `only ${stage}`}. ` : ''}The value can't be read back once it's saved.`,
      submitLabel: 'Save',
      runningLabel: 'Saving…',
      running,
      ready: value._tag !== 'Invalid' && Redacted.value(value.value) !== '',
      error: model.error,
      returnTo: h.props.returnTo,
      onSubmit: SecretDialogMessage.SubmittedForm(),
      onClose: SecretDialogMessage.ClosedDialog(),
      body: [
        ValueField(h, {
          id: h.id('value'),
          value: value.value,
          shown: model.shown,
          error: value._tag === 'Invalid' ? value.errors[0] : undefined,
          disabled: running,
          onInput: (v) => SecretDialogMessage.EditedValue({ value: v }),
          onToggle: SecretDialogMessage.ToggledShown(),
        }),
        replacing
          ? null
          : ScopeChoice(h, {
              name: h.id('scope'),
              stage,
              value: model.scope,
              disabled: running,
              onPick: (s) => SecretDialogMessage.PickedScope({ scope: s }),
            }),
      ],
    });
  },
});
