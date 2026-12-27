/**
 * The fix for a secret nothing sets, on the issue's page: its value, for the
 * stage it's missing on, reviewed before it's saved. Once it is, the issue is
 * read again and closes, and this goes with it.
 */
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Option, Redacted, Schema } from 'effect';
import { Command, UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { ToastProvider } from 'effect/ui/kit';
import { failureMessage } from '#domain/errors';
import { settingsHref } from '../../links.ts';
import { PutSecret } from '../../queries/secrets.ts';
import { Diff } from '../../ui/Diff.ts';
import { Button, QuietLink } from '../../ui/parts.ts';
import { ReviewDialog } from '../../ui/Review.ts';
import { EMPTY_VALUE, MASKED, SecretValue, SetSecretValidation, ValueField } from '../secrets/fields.ts';

const SetSecretMessage = UiSchema.TaggedEnum({
  EditedValue: { value: SecretValue },
  ToggledShown: {},
  Submitted: {},
  Confirmed: {},
  Closed: {},
  Saved: {},
  FailedSave: { reason: Schema.String },
});

export const SetSecret = Html.component({
  name: 'SetSecret',
  props: Schema.Struct({ app: AppName, stage: StageName, name: Schema.String }),
  model: Schema.Struct({
    form: SetSecretValidation.State,
    shown: Schema.Boolean,
    asking: Schema.Boolean,
    error: Schema.NullOr(Schema.String),
  }),
  message: SetSecretMessage,
  // A secret isn't kept past the page it was typed on.
  restore: false,
}).make({
  init: () => ({
    form: SetSecretValidation.init({ value: EMPTY_VALUE }),
    shown: false,
    asking: false,
    error: null,
  }),
  update: {
    EditedValue: ($, { value }) => $.evolve({ form: SetSecretValidation.change('value', value) }),
    ToggledShown: ($) => $.evolve({ shown: !$.model.shown }),
    Submitted: ($) =>
      Option.match(SetSecretValidation.validate($.model.form).value, {
        onNone: () => $.evolve({ form: () => SetSecretValidation.submit($.model.form) }),
        onSome: ({ value }) =>
          Redacted.value(value) === '' ? $.model : $.evolve({ asking: true, error: null }),
      }),
    Closed: ($) => $.evolve({ asking: false }),
    Confirmed: ($) =>
      Option.match(SetSecretValidation.validate($.model.form).value, {
        onNone: () => $.evolve({ asking: false }),
        onSome: ({ value }) => {
          const { app, stage, name } = $.props;
          return $.evolve({ error: null }).run(
            PutSecret.make({ app, stage, name, scope: 'stage', value }).pipe(
              Command.match({
                onSuccess: () => SetSecretMessage.Saved(),
                onFailure: (failure) => SetSecretMessage.FailedSave({ reason: failureMessage(failure) }),
              }),
            ),
          );
        },
      }),
    Saved: ($) =>
      $.evolve({ asking: false, form: SetSecretValidation.init({ value: EMPTY_VALUE }) }).send(
        ToastProvider,
        {
          _tag: 'RequestedAdd',
          toast: { id: 'set-secret', title: `Set ${$.props.name} on ${$.props.stage}`, type: 'success' },
        },
      ),
    FailedSave: ($, { reason }) => $.evolve({ error: reason }),
  },
  view: (h, model) => {
    const { app, stage, name } = h.props;
    const { value } = SetSecretValidation.validate(model.form).fields;
    const running = h.isRunning(PutSecret);
    const ready = value._tag !== 'Invalid' && Redacted.value(value.value) !== '';
    return h.form
      .class('issue-secret')
      .attr('novalidate', '')
      .on('submit', SetSecretMessage.Submitted())
      .children(
        ValueField(h, {
          id: h.id('value'),
          label: [h.span.class('mono').children(name), h.span.class('t-secondary').children(` on ${stage}`)],
          placeholder: 'Paste the value',
          value: value.value,
          shown: model.shown,
          error: value._tag === 'Invalid' ? value.errors[0] : undefined,
          disabled: running,
          onInput: (v) => SetSecretMessage.EditedValue({ value: v }),
          onToggle: SetSecretMessage.ToggledShown(),
        }),
        h.div.class('issue-secret-go').children(
          Button(h, { type: 'submit', size: 's', variant: 'primary', disabled: !ready || running })
            .id(h.id('submit'))
            .children(`Set on ${stage}`),
          QuietLink(h, settingsHref(app, { time: {}, stage }, 'secrets'), 'All secrets'),
        ),
        ReviewDialog(h, {
          key: 'review',
          open: model.asking,
          title: `Set ${name}`,
          where: { app, stage },
          target: ['secret'],
          description: `New requests on ${stage} read the value. The running deployment isn’t rebuilt.`,
          body: [
            Diff(h, {
              head: name,
              icon: 'key-round',
              end: `${stage} only`,
              lines: [
                { kind: 'removed', field: 'value', value: 'not set', prose: true },
                { kind: 'added', field: 'value', value: MASKED },
              ],
            }),
          ],
          confirmLabel: 'Set secret',
          running,
          error: model.error,
          returnTo: h.id('submit'),
          onConfirm: SetSecretMessage.Confirmed(),
          onClose: SetSecretMessage.Closed(),
        }),
      );
  },
});
