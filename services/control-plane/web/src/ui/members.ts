/** Platform members as the console shows them: a GitHub photo, a login, a row of faces. */
import type { Html } from 'effect/ui/html';

/**
 * A member's GitHub photo over their initials: the initials show while it loads, and stay if it
 * never does. Decorative: the login beside it names them.
 */
export const MemberAvatar = <M>(h: Html.H<M>, github: string, size: 's' | 'm' = 's') =>
  h.span
    .class('member-avatar')
    .attrs({ 'aria-hidden': 'true', 'data-size': size })
    .children(
      github.slice(0, 2),
      // An image with no alt text that fails to load shows nothing, leaving the initials.
      h.img.attrs({
        src: `https://github.com/${encodeURIComponent(github)}.png?size=64`,
        alt: '',
        loading: 'lazy',
        decoding: 'async',
      }),
    );

/** A member's photo and login, side by side. */
export const MemberName = <M>(h: Html.H<M>, github: string) =>
  h.span
    .class('inline-flex min-w-0 items-center gap-2')
    .children(MemberAvatar(h, github), h.span.class('truncate').children(github));

/**
 * The first few members' photos, overlapping, and how many more there are: who's in an org at a
 * glance. Screen readers hear the logins.
 */
export const MemberStack = <M>(h: Html.H<M>, members: ReadonlyArray<string>, max = 4) => {
  const shown = members.slice(0, max);
  const more = members.length - shown.length;
  return h.span
    .class('member-stack')
    .attr('title', members.join(', '))
    .children(
      shown.map((m) => MemberAvatar(h, m).key(m)),
      more > 0
        ? h.span.class('t-small t-secondary tabular pl-1.5').attr('aria-hidden', 'true').children(`+${more}`)
        : null,
      h.span.class('sr-only').children(members.join(', ')),
    );
};
