/**
 * A word of the console's own that needs a line of explanation ("Instance
 * mode"): drawn with a dotted underline, its definition shows on hover and on
 * keyboard focus, and it's the term's accessible description, so a screen
 * reader hears it too. One definition per term, here, so every page that says
 * the word explains it the same way.
 *
 * For any page (Overview's Production bar, Deployments' group header, Cost's
 * table): `Term(h, { key: 'instance', props: { term: 'instance' } })`, or with
 * other words for the same definition, `props: { term: 'instance', text: 'Instance' }`.
 */
import { Schema } from 'effect';
import { UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { Tooltip } from 'effect/ui/kit';

/** The terms, as the console names them, and what each means in a line. */
export const TERMS = {
  request: {
    name: 'Request mode',
    definition: 'The server runs once per request, billed by the millisecond, and costs nothing while idle.',
  },
  instance: {
    name: 'Instance mode',
    definition:
      'The server runs in environments that take many requests at once, billed for their memory while they live.',
  },
  protected: {
    name: 'Protected',
    definition:
      'Only the people let in can open it: members of the app’s org, platform admins, and the people and addresses in Settings › Access.',
  },
  token: {
    name: 'Access token',
    definition:
      'A protected stage’s sign-in cookie, minted for a script that can’t sign in. Nothing stores it: it ends when it expires or when the stage’s keys change.',
  },
  spans: {
    name: 'Spans',
    definition:
      'A trace’s spans are kept when it fails, runs slow or is sampled. The rest keep their summary and logs.',
  },
} as const;

export const TermName = Schema.Literals(['request', 'instance', 'protected', 'token', 'spans']);
export type TermName = typeof TermName.Type;

const TermMessage = UiSchema.TaggedEnum({ RequestedOpen: {}, RequestedClose: {} });

export const Term = Html.component({
  name: 'Term',
  props: Schema.Struct({
    term: TermName,
    /** The words drawn, when not the term's name ("Instance" in a narrow column). */
    text: Schema.optional(Schema.String),
  }),
  model: Schema.Struct({ open: Schema.Boolean }),
  message: TermMessage,
  restore: false,
}).make({
  init: () => ({ open: false }),
  update: {
    RequestedOpen: ($) => $.evolve({ open: true }),
    RequestedClose: ($) => $.evolve({ open: false }),
  },
  view: (h, model) => {
    const { name, definition } = TERMS[h.props.term];
    return Tooltip(h, {
      props: { open: model.open, describesTrigger: true, side: 'top', sideOffset: 6, collisionPadding: 8 },
      onEmit: {
        RequestedOpen: () => TermMessage.RequestedOpen(),
        RequestedClose: () => TermMessage.RequestedClose(),
      },
      view: (tooltip) =>
        h.span
          .class('contents')
          .children(
            tooltip.trigger(h.button.class('term').attr('type', 'button')).children(h.props.text ?? name),
            tooltip
              .positioner(h.div.class('tip-positioner'))
              .children(tooltip.popup(h.div.class('tip')).children(definition)),
          ),
    });
  },
});
