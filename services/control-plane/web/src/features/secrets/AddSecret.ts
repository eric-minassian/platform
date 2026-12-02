/**
 * The form at the top of the Secrets page, for a secret by any name: its
 * name (typed in capitals), its value and where it applies. Saved, the name
 * and value clear for the next. Its own component: a `Redacted` in its state
 * keeps the whole of it out of what Back and forward restore.
 */
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Option, Redacted, Schema } from 'effect';
import { Command, UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { ToastProvider } from 'effect/ui/kit';
import { failureMessage } from '#domain/errors';
import { PutSecret, SecretScope } from '../../queries/secrets.ts';
import { Button } from '../../ui/parts.ts';
import { AddSecretValidation, EMPTY_VALUE, ScopeChoice, SecretValue, ValueField } from './fields.ts';

const blank = () => AddSecretValidation.init({ name: '', value: EMPTY_VALUE });

const AddSecretMessage = UiSchema.TaggedEnum({
  EditedName: { name: Schema.String },
  EditedValue: { value: SecretValue },
  ToggledShown: {},
  PickedScope: { scope: SecretScope },
  SubmittedForm: {},
  Saved: { name: Schema.String, scope: SecretScope },
  Failed: { reason: Schema.String },
});

export const AddSecret = Html.component({
  name: 'AddSecret',
  props: Schema.Struct({ app: AppName, stage: StageName }),
  model: Schema.Struct({ form: AddSecretValidation.State, scope: SecretScope, shown: Schema.Boolean }),
  message: AddSecretMessage,
}).make({
  init: () => ({ form: blank(), scope: 'shared' as const, shown: false }),
  update: {
    EditedName: ($, { name }) => $.evolve({ form: AddSecretValidation.change('name', name.toUpperCase()) }),
    EditedValue: ($, { value }) => $.evolve({ form: AddSecretValidation.change('value', value) }),
    ToggledShown: ($) => $.evolve({ shown: !$.model.shown }),
    PickedScope: ($, { scope }) => $.evolve({ scope }),
    SubmittedForm: ($) => {
      const { app, stage } = $.props;
      const { scope } = $.model;
      return Option.match(AddSecretValidation.validate($.model.form).value, {
        onNone: () => $.evolve({ form: () => AddSecretValidation.submit($.model.form) }),
        onSome: ({ name, value }) =>
          name === '' || Redacted.value(value) === ''
            ? $.model
            : $.run(
                PutSecret.make({ app, stage, name, scope, value }).pipe(
                  Command.match({
                    onSuccess: () => AddSecretMessage.Saved({ name, scope }),
                    onFailure: (failure) => AddSecretMessage.Failed({ reason: failureMessage(failure) }),
                  }),
                ),
              ),
      });
    },
    // The name and value clear, so the form stops holding the value; where it applies stays.
    Saved: ($, { name, scope }) =>
      $.evolve({ form: blank(), shown: false }).send(ToastProvider, {
        _tag: 'RequestedAdd',
        toast: {
          id: `secret:${name}`,
          title: `Saved ${name} for ${scope === 'shared' ? 'all stages' : $.props.stage}`,
          type: 'success',
        },
      }),
    Failed: ($, { reason }) =>
      $.send(ToastProvider, {
        _tag: 'RequestedAdd',
        toast: { id: `secret-failed:${reason}`, title: reason, type: 'error' },
      }),
  },
  view: (h, model) => {
    const { app, stage } = h.props;
    const { fields, value } = AddSecretValidation.validate(model.form);
    const saving = h.isRunning(PutSecret);
    const ready = Option.isSome(value) && value.value.name !== '' && Redacted.value(value.value.value) !== '';
    const nameId = h.id('name');
    const error = (field: (typeof fields)[keyof typeof fields]) =>
      field._tag === 'Invalid' ? field.errors[0] : undefined;
    const nameError = error(fields.name);
    return h.form
      .class('panel')
      .attrs({ 'aria-label': 'Add secret', novalidate: '' })
      .on('submit', () => (ready && !saving ? AddSecretMessage.SubmittedForm() : undefined))
      .children(
        h.header
          .class('panel-header')
          .children(h.div.class('panel-heading').children(h.h2.class('panel-title').children('Add secret'))),
        h.div.class('panel-body grid gap-5').children(
          h.div.class('grid grid-cols-1 items-start gap-4 sm:grid-cols-2').children(
            h.div.class('field').children(
              h.label.class('field-label').attr('for', nameId).children('Name'),
              h.input
                .id(nameId)
                .class('ctl mono')
                .attrs({
                  placeholder: 'e.g. STRIPE_KEY',
                  autocomplete: 'off',
                  spellcheck: 'false',
                  'aria-invalid': nameError === undefined ? undefined : 'true',
                  'aria-describedby': nameError === undefined ? undefined : `${nameId}-error`,
                })
                .disabled(saving)
                .value(fields.name.value)
                .on('input', ({ value: name }) => AddSecretMessage.EditedName({ name })),
              nameError === undefined
                ? null
                : h.p.id(`${nameId}-error`).class('field-error').children(nameError),
            ),
            ValueField(h, {
              id: h.id('value'),
              value: fields.value.value,
              shown: model.shown,
              error: error(fields.value),
              disabled: saving,
              onInput: (v) => AddSecretMessage.EditedValue({ value: v }),
              onToggle: AddSecretMessage.ToggledShown(),
            }),
          ),
          ScopeChoice(h, {
            name: h.id('scope'),
            stage,
            value: model.scope,
            disabled: saving,
            onPick: (scope) => AddSecretMessage.PickedScope({ scope }),
          }),
        ),
        h.footer
          .class('panel-footer flex flex-wrap items-center gap-2')
          .children(
            h.span
              .class('t-small t-secondary min-w-0 flex-1')
              .children(
                'Or from a terminal: ',
                h.code.class('mono text-[var(--heading)]').children(`plat secrets set NAME --app ${app}`),
              ),
            Button(h, { variant: 'primary', size: 's', type: 'submit', disabled: saving || !ready }).children(
              saving ? 'Saving…' : 'Save',
            ),
          ),
      );
  },
});
