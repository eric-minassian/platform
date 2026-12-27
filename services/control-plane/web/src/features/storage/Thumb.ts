/**
 * A file in a list, as its picture: an image itself, or what kind of file it is. An image's link
 * lasts minutes and a list is scrolled for longer, so one that no longer opens is asked for again,
 * once.
 */
import { Schema } from 'effect';
import { Command, UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { GetFileLinks } from '../../queries/files.ts';
import { Icon } from '../../ui/Icon.ts';
import { kindOf } from './kinds.ts';
import { Place } from './uploads.ts';

const ThumbMessage = UiSchema.TaggedEnum({
  FailedToOpen: {},
  GotLink: { url: Schema.NullOr(Schema.String) },
});

export const Thumb = Html.component({
  name: 'Thumb',
  props: Schema.Struct({
    place: Place,
    file: Schema.String,
    /** Its link as listed: an image without one is too large to draw. */
    url: Schema.optional(Schema.String),
    /** No room for the kind's name under its icon. */
    small: Schema.optional(Schema.Boolean),
  }),
  model: Schema.Struct({
    /** The listed link that didn't open. */
    failed: Schema.NullOr(Schema.String),
    /** The one asked for in its place; null until it's here, and when it doesn't open either. */
    fresh: Schema.NullOr(Schema.String),
  }),
  message: ThumbMessage,
  restore: false,
}).make({
  init: () => ({ failed: null, fresh: null }),
  update: ($, message) =>
    ThumbMessage.match(message, {
      FailedToOpen: () => {
        const { place, file, url = null } = $.props;
        if ($.model.failed === url) return $.evolve({ fresh: null });
        return $.evolve({ failed: url, fresh: null }).run(
          GetFileLinks.make({ ...place, keys: [file], download: false }).pipe(
            Command.match({
              onSuccess: ([link]) => ThumbMessage.GotLink({ url: link ?? null }),
              onFailure: () => ThumbMessage.GotLink({ url: null }),
            }),
          ),
        );
      },
      GotLink: ({ url }) => $.evolve({ fresh: url }),
    }),
  view: (h, model) => {
    const { file, url, small } = h.props;
    const src = url !== undefined && model.failed === url ? model.fresh : url;
    const { icon, label } = kindOf(file);
    return src !== undefined && src !== null
      ? h.img
          .key('image')
          .class('st-img')
          .attrs({ src, alt: '', loading: 'lazy', decoding: 'async', draggable: 'false' })
          .on('error', ThumbMessage.FailedToOpen())
      : h.span
          .key('kind')
          .class('st-kind')
          .attr('aria-hidden', 'true')
          .children(Icon(h, icon, small ? 'm' : 'l'), small ? null : h.span.children(label));
  },
});
