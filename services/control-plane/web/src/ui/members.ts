/** Platform members as the console shows them: a GitHub photo, a login, a row of faces. */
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
  options: { readonly key: string; readonly size?: 's' | 'm'; readonly title?: string },
) =>
  Avatar(h, {
    key: options.key,
    props: { src: `https://github.com/${encodeURIComponent(github)}.png?size=64` },
    view: (avatar) =>
      avatar
        .root(
          h.span
            .class('member-avatar')
            .attrs({ 'aria-hidden': 'true', 'data-size': options.size ?? 's', title: options.title }),
        )
        .children(
          avatar.image(h.img.attrs({ alt: '', decoding: 'async' })),
          avatar.fallback(h.span)?.children(initialsOf(github)),
        ),
  });

/**
 * A member's photo and login, side by side, and a note after the login ("you") on its baseline.
 * The photo's box is the same loaded or not, so rows of members keep one height. Once per login in
 * a component, unless `key` differs.
 */
export const MemberName = <M>(
  h: Html.H<M>,
  github: string,
  options: { readonly key?: string; readonly note?: string | undefined } = {},
) =>
  h.span
    .class('member-name')
    .children(
      MemberAvatar(h, github, { key: options.key ?? `member:${github}` }),
      h.span
        .class('member-name-text')
        .children(
          h.span.class('truncate').children(github),
          options.note === undefined ? null : h.span.class('member-name-note').children(options.note),
        ),
    );

/**
 * The first few members' photos, overlapping, and how many more there are: who's in an org at a
 * glance. Screen readers hear the logins. `key` tells apart the stacks one component draws.
 */
export const MemberStack = <M>(h: Html.H<M>, members: ReadonlyArray<string>, key: string, max = 4) => {
  const shown = members.slice(0, max);
  const more = members.length - shown.length;
  return h.span
    .class('member-stack')
    .attr('title', members.join(', '))
    .children(
      shown.map((m) => MemberAvatar(h, m, { key: `${key}:${m}` })),
      more > 0
        ? h.span.class('t-small t-secondary tabular pl-1.5').attr('aria-hidden', 'true').children(`+${more}`)
        : null,
      h.span.class('sr-only').children(members.join(', ')),
    );
};
