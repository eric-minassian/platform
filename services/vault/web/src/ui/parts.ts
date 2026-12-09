/**
 * The vault's stateless parts, as view functions of `h`: each returns its
 * root builder, so the caller chains handlers and children on it. Styles come
 * from `index.css` (the tokens in `tokens.css`).
 */
import type { View } from 'effect/ui';
import type { Html } from 'effect/ui/html';
import { Icon, type IconName } from './Icon.ts';

export interface ButtonOptions {
  readonly variant?: 'primary' | 'danger' | 'link' | undefined;
  readonly size?: 'l' | 's' | undefined;
  readonly icon?: IconName | undefined;
  /** Running: the label says so, and clicks are ignored. */
  readonly busy?: boolean | undefined;
  readonly disabled?: boolean | undefined;
  readonly type?: 'button' | 'submit' | undefined;
}

/**
 * A button; its text is its children. A disabled one stays focusable
 * (`aria-disabled`), and the caller's handler returns no message for it.
 */
export const Button = <M>(h: Html.H<M>, options: ButtonOptions = {}) => {
  const el = h.button.class('btn').attrs({
    type: options.type ?? 'button',
    'data-variant': options.variant,
    'data-size': options.size,
    'aria-disabled': options.disabled || options.busy ? 'true' : undefined,
    'aria-busy': options.busy ? 'true' : undefined,
  });
  return options.icon === undefined ? el : el.children(Icon(h, options.icon));
};

export type Tone = 'info' | 'ok' | 'warn' | 'bad';

const FLASH_ICON: Record<Tone, IconName> = { info: 'info', ok: 'ok', warn: 'warn', bad: 'bad' };

/** A message in the flow of the page: `alert` for a failure the person should hear at once. */
export const Flash = <M, C extends View.Children<M>>(
  h: Html.H<M>,
  options: {
    readonly tone: Tone;
    readonly title?: string | undefined;
    readonly children: C;
    readonly alert?: boolean;
  },
) =>
  h.div
    .class('flash')
    .attrs({
      'data-tone': options.tone === 'info' ? undefined : options.tone,
      role: options.alert ? 'alert' : 'status',
    })
    .children(
      Icon(h, FLASH_ICON[options.tone]),
      h.div
        .class('flash-body')
        .children(
          options.title === undefined ? null : h.div.class('flash-title').children(options.title),
          h.div.children(options.children),
        ),
    );

/**
 * A link to a path the server answers (sign-in), not one of the page's
 * routes: `rel="external"` has the browser load it rather than the Router.
 */
export const ServerLink = <M>(h: Html.H<M>, href: string, button?: 'primary' | 'normal') =>
  h.a.class(button === undefined ? 'link' : 'btn').attrs({
    href,
    rel: 'external',
    'data-variant': button === 'primary' ? 'primary' : undefined,
    'data-size': button === undefined ? undefined : 'l',
  });

/**
 * The top of a card: its mark, title and what it's for, and the host of the
 * app that asked for a key, so the person sees where it's going.
 */
export const CardHead = <M>(
  h: Html.H<M>,
  options: {
    readonly icon: IconName;
    readonly title: string;
    readonly lead?: string | undefined;
    readonly host?: string | null | undefined;
  },
) =>
  h.div
    .class('card-head')
    .children(
      h.div.class('mark').children(Icon(h, options.icon, true)),
      h.h1.class('t-heading-l').children(options.title),
      options.lead === undefined ? null : h.p.class('t-secondary text-pretty').children(options.lead),
      options.host === undefined || options.host === null
        ? null
        : h.p.class('t-small t-secondary').children(h.span.class('mono').children(options.host)),
    );

/** A page of the vault: one centred column, wider for the manage page. */
export const Page = <M, C extends View.Children<M>>(h: Html.H<M>, children: C, wide = false) =>
  h.main.class('page').children(
    h.div
      .class('column')
      .attrs({ 'data-wide': wide ? '' : undefined })
      .children(...children),
  );

/** Where the vault's own sign-in starts, coming back to `back` (a path on the vault). */
export const signInHref = (back: string, again = false) =>
  `/__platform/auth/${again ? 'reauth' : 'login'}?redirect=${encodeURIComponent(back)}`;
