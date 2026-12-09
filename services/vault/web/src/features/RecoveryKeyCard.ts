/**
 * A new recovery key, shown once: to copy, save as a file or write down,
 * then confirmed by typing its last group before the owner saves it. The
 * owner holds the key (`Redacted` in its Model, so it never lands in history
 * state) and runs the save; this card says when to.
 */
import { newRecoveryKey } from '@ericminassian/platform-core/vault';
import { Effect, Redacted, Schema } from 'effect';
import { Command, UiSchema } from 'effect/ui';
import { Html, HtmlFiles } from 'effect/ui/html';
import { Button, Flash } from '../ui/parts.ts';

/** What people type, read the way `parseRecoveryKey` reads it. */
const normalized = (text: string) =>
  text.toUpperCase().replace(/[\s-]/g, '').replace(/[IL]/g, '1').replace(/O/g, '0');

/** A new recovery key, for the issuer to map to its own message (`Command.map`). */
export const MakeRecoveryKey = Command.make('MakeRecoveryKey', {}, () =>
  Effect.sync(() => Redacted.make(newRecoveryKey())),
);

const CopyKey = Command.make(
  'CopyRecoveryKey',
  { args: { key: Schema.Redacted(Schema.String) } },
  ({ key }) =>
    Effect.tryPromise(() => navigator.clipboard.writeText(Redacted.value(key))).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
      Effect.map((copied) => RecoveryKeyMessage.Copied({ copied })),
    ),
);

const DownloadKey = Command.make(
  'DownloadRecoveryKey',
  { args: { key: Schema.Redacted(Schema.String), account: Schema.String } },
  ({ key, account }) =>
    HtmlFiles.download(
      new File(
        [`Vault recovery key\n${window.location.origin}\n${account}\n\n${Redacted.value(key)}\n`],
        'vault-recovery-key.txt',
        { type: 'text/plain' },
      ),
    ),
);

const RecoveryKeyMessage = UiSchema.TaggedEnum({
  ClickedCopy: {},
  Copied: { copied: Schema.Boolean },
  ClickedDownload: {},
  EditedConfirm: { value: Schema.String },
  Submitted: {},
});

export const RecoveryKeyEvents = UiSchema.TaggedEnum({
  /** The last group was typed back: the owner saves the key. */
  Confirmed: {},
});

export const RecoveryKeyCard = Html.component({
  name: 'RecoveryKeyCard',
  props: Schema.Struct({
    recovery: Schema.Redacted(Schema.String),
    /** Who the key is for, written in the saved file. */
    account: Schema.String,
    /** What the confirm button does. */
    action: Schema.String,
    busy: Schema.Boolean,
    error: Schema.NullOr(Schema.String),
  }),
  model: Schema.Struct({ typed: Schema.String, copied: Schema.NullOr(Schema.Boolean) }),
  message: RecoveryKeyMessage,
  events: RecoveryKeyEvents,
}).make({
  init: () => ({ typed: '', copied: null }),
  update: {
    ClickedCopy: ($) => $.run(CopyKey.make({ key: $.props.recovery })),
    Copied: ($, { copied }) => $.evolve({ copied }),
    ClickedDownload: ($) =>
      $.run(DownloadKey.make({ key: $.props.recovery, account: $.props.account }).pipe(Command.asNoop)),
    EditedConfirm: ($, { value }) => $.evolve({ typed: value }),
    Submitted: ($) => {
      const groups = Redacted.value($.props.recovery).split('-');
      const matches = normalized($.model.typed) === normalized(groups.at(-1) ?? '');
      return matches && !$.props.busy ? $.emit(RecoveryKeyEvents.Confirmed()) : $.model;
    },
  },
  view: (h, model) => {
    const { busy, error, action } = h.props;
    const groups = Redacted.value(h.props.recovery).split('-');
    const last = groups.at(-1) ?? '';
    const typedRight = normalized(model.typed) === normalized(last);
    const fieldId = h.id('confirm');
    return h.form
      .class('grid gap-5')
      .attrs({ novalidate: '' })
      .on('submit', () => RecoveryKeyMessage.Submitted())
      .children(
        h.div
          .class('recovery-key')
          .attrs({ role: 'group', 'aria-label': 'Recovery key' })
          .children(groups.map((group, i) => h.span.key(String(i)).children(group))),
        h.div.class('grid grid-cols-2 gap-2').children(
          Button(h, { icon: model.copied === true ? 'check' : 'copy' })
            .on('click', RecoveryKeyMessage.ClickedCopy())
            .children(model.copied === true ? 'Copied' : 'Copy'),
          Button(h, { icon: 'download' })
            .on('click', RecoveryKeyMessage.ClickedDownload())
            .children('Save as file'),
        ),
        model.copied === false
          ? Flash(h, {
              tone: 'warn',
              children: ['This browser didn’t allow copying. Save it as a file, or write it down.'],
            })
          : null,
        h.div.class('field').children(
          h.label
            .class('field-label')
            .attr('for', fieldId)
            .children('Type its last four characters to confirm you saved it'),
          h.input
            .id(fieldId)
            .class('ctl mono')
            .attrs({ autocomplete: 'off', spellcheck: 'false', autocapitalize: 'characters', maxlength: '9' })
            .disabled(busy)
            .value(model.typed)
            .on('input', ({ value }) => RecoveryKeyMessage.EditedConfirm({ value })),
        ),
        error === null ? null : Flash(h, { tone: 'bad', alert: true, children: [error] }),
        Button(h, { variant: 'primary', size: 'l', type: 'submit', busy, disabled: !typedRight }).children(
          busy ? `${action}…` : action,
        ),
      );
  },
});
