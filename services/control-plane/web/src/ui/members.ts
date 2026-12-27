/** Platform members as the console shows them: a GitHub photo and a login. */
import type { Html } from 'effect/ui/html';
import { Avatar } from 'effect/ui/kit';

/** Two letters for a login: each part's first of a hyphenated one ("rin-okada" → "ro"), else its first two. */
export const initialsOf = (github: string) => {
  const parts = github.split(/[-_.]+/).filter((p) => p !== '');
  return parts.length >= 2 ? `${parts[0]![0]}${parts[1]![0]}` : github.slice(0, 2);
};

/**
 * A member's GitHub photo, or their initials while it loads and if it never does (offline, a
 * blocked host, a login GitHub doesn't know). Decorative: the login beside it names them.
 * `key` tells apart the avatars one component draws, so a login shown twice needs two.
 */
export const MemberAvatar = <M>(
  h: Html.H<M>,
  github: string,
  options: { readonly key: string; readonly title?: string },
) =>
  Avatar(h, {
    key: options.key,
    props: { src: `https://github.com/${encodeURIComponent(github)}.png?size=64` },
    view: (avatar) =>
      avatar
        .root(h.span.class('member-avatar').attrs({ 'aria-hidden': 'true', title: options.title }))
        .children(
          avatar.image(h.img.attrs({ alt: '', decoding: 'async' })),
          avatar.fallback(h.span)?.children(initialsOf(github)),
        ),
  });

/**
 * A member's photo and login, side by side, and a note after the login ("you") on its baseline.
 * The photo's box is the same loaded or not, so rows of members keep one height. Once per login in
 * a component.
 */
export const MemberName = <M>(
  h: Html.H<M>,
  github: string,
  options: { readonly note?: string | undefined } = {},
) =>
  h.span
    .class('member-name')
    .children(
      MemberAvatar(h, github, { key: `member:${github}` }),
      h.span
        .class('member-name-text')
        .children(
          h.span.class('truncate').children(github),
          options.note === undefined ? null : h.span.class('member-name-note').children(options.note),
        ),
    );
