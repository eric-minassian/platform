/**
 * One mark on a stage's lane: a deployment, or several made close together, on the moment it was
 * made. It's a link to the deployment it stands for, and says which on hover and focus.
 */
import { Schema } from 'effect';
import { UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { Tooltip } from 'effect/ui/kit';

const LaneMarkMessage = UiSchema.TaggedEnum({ RequestedOpen: {}, RequestedClose: {} });

const Line = Schema.Struct({ id: Schema.String, text: Schema.String });

export const LaneMark = Html.component({
  name: 'LaneMark',
  props: Schema.Struct({
    href: Schema.String,
    /** The deployment's id, as lists show it. */
    id: Schema.String,
    /** Its place on the line, 0 to 100. */
    at: Schema.Finite,
    /** The deployments it stands for, newest first. */
    lines: Schema.Array(Line),
    live: Schema.Boolean,
    failed: Schema.Boolean,
    named: Schema.Literals(['always', 'wide', 'never']),
  }),
  model: Schema.Struct({ open: Schema.Boolean }),
  message: LaneMarkMessage,
  restore: false,
}).make({
  init: () => ({ open: false }),
  update: {
    RequestedOpen: ($) => $.evolve({ open: true }),
    RequestedClose: ($) => $.evolve({ open: false }),
  },
  view: (h, model) => {
    const { href, id, at, lines, live, failed, named } = h.props;
    const count = lines.length;
    return Tooltip(h, {
      props: { open: model.open, describesTrigger: true, side: 'top', sideOffset: 2, collisionPadding: 16 },
      onEmit: {
        RequestedOpen: () => LaneMarkMessage.RequestedOpen(),
        RequestedClose: () => LaneMarkMessage.RequestedClose(),
      },
      view: (tooltip) =>
        h.span
          .class('lane-mark')
          .attrs({
            'data-live': live ? '' : undefined,
            'data-failed': failed ? '' : undefined,
            'data-many': count > 1 ? '' : undefined,
            'data-named': named,
            'data-edge': at < 6 ? 'start' : undefined,
          })
          .style({ left: `${at.toFixed(2)}%` })
          .children(
            tooltip
              .trigger(
                h.a
                  .class('lane-dot')
                  .attrs({ href, 'aria-label': `${id}${live ? ', current' : failed ? ', failed' : ''}` }),
              )
              .children(h.i.attr('aria-hidden', 'true').children(count > 1 ? String(count) : null)),
            named === 'never'
              ? null
              : h.span
                  .class('lane-name')
                  .attr('aria-hidden', 'true')
                  .children(
                    h.span.class('mono').children(id),
                    count > 1 ? h.span.children(`+${count - 1}`) : null,
                    live ? h.span.children('Current') : null,
                  ),
            tooltip
              .positioner(h.div.class('tip-positioner'))
              .children(
                tooltip
                  .popup(h.div.class('tip lane-tip'))
                  .children(
                    lines.map((line) =>
                      h.div
                        .key(line.id)
                        .children(h.b.class('mono').children(line.id), h.span.children(line.text)),
                    ),
                  ),
              ),
          ),
    });
  },
});
