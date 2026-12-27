/**
 * A figure before a deployment and after it, with the change between them: the values in ink, the
 * change in red only where it's worse (`domain/impact.ts`).
 */
import type { Html } from 'effect/ui/html';
import type { ImpactFigure as Figure } from '#domain/impact';

export const ImpactFigure = <M>(h: Html.H<M>, figure: Figure) =>
  h.span.class('impact').children(
    figure.before === undefined
      ? null
      : [
          h.span.key('before').class('impact-was').children(figure.before),
          h.span.key('to').class('impact-to').attrs({ role: 'img', 'aria-label': 'to' }).children('→'),
        ],
    h.b.key('after').children(figure.after),
    figure.change === undefined
      ? null
      : h.span
          .key('change')
          .class('dep-change')
          .attr('data-worse', figure.worse ? '' : undefined)
          .children(figure.change),
  );
