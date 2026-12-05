/**
 * An action that's off for a reason, and says it: the button stays in its place, focusable
 * (`aria-disabled`, as every off `Button` is), and its reason shows on hover, on keyboard focus and
 * on a press, since a phone has no hover. The reason is the button's accessible description, so a
 * screen reader hears it with the name. For "Roll back" when the deployments to roll back to
 * couldn't be read, or "Start experiment" on a flag that isn't declared.
 */
import { Schema } from 'effect';
import { UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { Tooltip } from 'effect/ui/kit';
import { Icon, type IconName } from './Icon.ts';
import { ICONS } from './icons.ts';

const IconNameSchema = Schema.Literals(Object.keys(ICONS) as [IconName, ...Array<IconName>]);

const WhyOffMessage = UiSchema.TaggedEnum({ RequestedOpen: {}, RequestedClose: {}, ClickedButton: {} });

export const WhyOff = Html.component({
  name: 'WhyOff',
  props: Schema.Struct({
    label: Schema.String,
    why: Schema.String,
    icon: Schema.optional(IconNameSchema),
    size: Schema.optional(Schema.Literal('s')),
    variant: Schema.optional(Schema.Literals(['normal', 'primary'])),
  }),
  model: Schema.Struct({
    open: Schema.Boolean,
    /** It shows because of a press: the next press puts it away. Hover or focus showed it otherwise. */
    pressed: Schema.Boolean,
  }),
  message: WhyOffMessage,
  restore: false,
}).make({
  init: () => ({ open: false, pressed: false }),
  update: {
    RequestedOpen: ($) => $.evolve({ open: true }),
    RequestedClose: ($) => $.evolve({ open: false, pressed: false }),
    // A press says why, and a second one puts it away: a tap is a phone's only way to ask. A press
    // on one that focus or hover already showed (Enter on it, a click under the pointer) keeps it.
    ClickedButton: ($) =>
      $.model.open && $.model.pressed
        ? $.evolve({ open: false, pressed: false })
        : $.evolve({ open: true, pressed: true }),
  },
  view: (h, model) => {
    const { label, why, icon, size, variant } = h.props;
    return Tooltip(h, {
      props: {
        open: model.open,
        describesTrigger: true,
        closeOnClick: false,
        side: 'top',
        sideOffset: 6,
        // The page's card sits 8px in from the window: the tip keeps inside it.
        collisionPadding: 16,
      },
      onEmit: {
        RequestedOpen: () => WhyOffMessage.RequestedOpen(),
        RequestedClose: () => WhyOffMessage.RequestedClose(),
      },
      view: (tooltip) =>
        h.span.class('contents').children(
          tooltip
            .trigger(
              h.button.class('btn').attrs({
                type: 'button',
                'aria-disabled': 'true',
                'data-size': size,
                'data-variant': variant === 'primary' ? 'primary' : undefined,
              }),
            )
            .on('click', WhyOffMessage.ClickedButton())
            .children(icon === undefined ? null : h.span.class('inline-flex').children(Icon(h, icon)), label),
          tooltip
            .positioner(h.div.class('tip-positioner'))
            .children(tooltip.popup(h.div.class('tip')).children(why)),
        ),
    });
  },
});
