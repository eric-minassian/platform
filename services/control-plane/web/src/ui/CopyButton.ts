/**
 * A button that copies something and says so: an address, an id, a block of
 * JSON. The toast names what was copied, since the button is often an icon.
 *
 *   CopyButton(h, { key: 'copy-id', props: { text: trace.id, what: 'the trace’s id' } })
 *
 * An icon by default; with `label`, a button with words.
 */
import { Schema } from 'effect';
import { Command, UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { ToastProvider } from 'effect/ui/kit';
import { CopyText } from './clipboard.ts';
import { Button, IconButton } from './parts.ts';

const CopyMessage = UiSchema.TaggedEnum({
  ClickedCopy: {},
  CompletedCopy: { ok: Schema.Boolean },
});

export const CopyButton = Html.component({
  name: 'CopyButton',
  props: Schema.Struct({
    text: Schema.String,
    /** What it copies, in the button's name and the toast: "the link", "the item as JSON". */
    what: Schema.String,
    /** The button's words; an icon alone without them. */
    label: Schema.optional(Schema.String),
    size: Schema.optional(Schema.Literals(['s', 'xs'])),
    /** What it copies is a link. */
    link: Schema.optional(Schema.Boolean),
    /** Words without a frame, beside others like it. */
    quiet: Schema.optional(Schema.Boolean),
  }),
  model: Schema.Null,
  message: CopyMessage,
}).make({
  init: () => null,
  update: ($, message) =>
    CopyMessage.match(message, {
      ClickedCopy: () =>
        $.run(
          CopyText.make({ text: $.props.text }).pipe(Command.map((ok) => CopyMessage.CompletedCopy({ ok }))),
        ),
      CompletedCopy: ({ ok }) =>
        $.send(ToastProvider, {
          _tag: 'RequestedAdd',
          toast: ok
            ? { id: 'copied', title: `Copied ${$.props.what}`, type: 'success' }
            : { id: 'copied', title: 'Couldn’t copy to the clipboard', type: 'error' },
        }),
    }),
  view: (h) => {
    const { what, label, size = 's', quiet, link } = h.props;
    const icon = link ? 'link' : 'copy';
    return label === undefined
      ? IconButton(h, { icon, label: `Copy ${what}`, size }).on('click', CopyMessage.ClickedCopy())
      : Button(h, { icon, size, variant: quiet ? 'link' : 'normal' })
          .attr('aria-label', label === `Copy ${what}` ? undefined : `${label}: copy ${what}`)
          .on('click', CopyMessage.ClickedCopy())
          .children(label);
  },
});
