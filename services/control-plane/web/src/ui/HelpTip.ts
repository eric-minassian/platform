/**
 * A question mark beside a heading or a control, and what it means in a line or two on hover, on
 * keyboard focus and on a press, since a phone has no hover. For how a figure was come by, or where
 * a list gets its rows: what a reader may wonder once. What they need to act on goes on the page.
 *
 *   HelpTip(h, { key: 'help', props: { label: 'About costs by node', text: 'Each service’s bill …' } })
 */
import { Schema } from 'effect';
import { UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { Tooltip } from 'effect/ui/kit';
import { Icon } from './Icon.ts';

const HelpTipMessage = UiSchema.TaggedEnum({ RequestedOpen: {}, RequestedClose: {}, ClickedMark: {} });

export const HelpTip = Html.component({
  name: 'HelpTip',
  props: Schema.Struct({ label: Schema.String, text: Schema.String }),
  model: Schema.Struct({
    open: Schema.Boolean,
    /** It shows because of a press: the next press puts it away. Hover or focus showed it otherwise. */
    pressed: Schema.Boolean,
  }),
  message: HelpTipMessage,
  restore: false,
}).make({
  init: () => ({ open: false, pressed: false }),
  update: {
    RequestedOpen: ($) => $.evolve({ open: true }),
    RequestedClose: ($) => $.evolve({ open: false, pressed: false }),
    ClickedMark: ($) =>
      $.model.open && $.model.pressed
        ? $.evolve({ open: false, pressed: false })
        : $.evolve({ open: true, pressed: true }),
  },
  view: (h, model) =>
    Tooltip(h, {
      props: {
        open: model.open,
        describesTrigger: true,
        closeOnClick: false,
        side: 'top',
        sideOffset: 6,
        collisionPadding: 16,
      },
      onEmit: {
        RequestedOpen: () => HelpTipMessage.RequestedOpen(),
        RequestedClose: () => HelpTipMessage.RequestedClose(),
      },
      view: (tooltip) =>
        h.span.class('contents').children(
          tooltip
            .trigger(h.button.class('help-tip').attrs({ type: 'button', 'aria-label': h.props.label }))
            .on('click', HelpTipMessage.ClickedMark())
            .children(Icon(h, 'circle-question-mark', 'm')),
          tooltip
            .positioner(h.div.class('tip-positioner'))
            .children(tooltip.popup(h.div.class('tip')).children(h.props.text)),
        ),
    }),
});

/** Its place in a line that's still read, so the words after it are where they'll be. */
export const HelpTipPlace = <M>(h: Html.H<M>) =>
  h.span
    .class('help-tip invisible')
    .attr('aria-hidden', 'true')
    .children(Icon(h, 'circle-question-mark', 'm'));
