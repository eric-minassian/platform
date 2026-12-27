/**
 * Signed out: GitHub sign-in for people, and a pointer to the CLI for agents
 * (the full guide is in the HTML served before the console loads, and at
 * `/llms.txt`). The server sends a login it turned away back here with
 * `?denied=<login>`.
 */
import '../styles/login.css';
import { Schema } from 'effect';
import { Head } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { AppRoute } from '../routes.ts';
import { Icon } from '../ui/Icon.ts';
import { Flash, Link } from '../ui/parts.ts';

const LoginRoute = AppRoute.subset(['Login']);

const githubMark = <M>(h: Html.H<M>) =>
  h.svg
    .class('icon')
    .attrs({ viewBox: '0 0 16 16', 'aria-hidden': 'true', fill: 'currentColor', stroke: 'none' })
    .children(
      h.path.attr(
        'd',
        'M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0016 8c0-4.42-3.58-8-8-8z',
      ),
    );

export const LoginPage = Html.component({
  name: 'LoginPage',
  props: Schema.Struct({ route: LoginRoute }),
  model: Schema.Null,
  message: Schema.Never,
}).make({
  init: () => null,
  update: ($) => $.model,
  head: () => [Head.title('Sign in')],
  view: (h) => {
    // The server keeps only a path on this site (`safeRedirect`).
    const redirect = h.props.route.search.redirect ?? '/';
    const denied = h.props.route.search.denied;
    return h.main.class('login').children(
      h.div.class('login-box').children(
        h.section.class('login-card').children(
          // As the console's own switcher shows the platform, so the mark stays put past the sign-in.
          h.span
            .class('app-mark')
            .attrs({ 'data-size': 'l', 'data-platform': '', 'aria-hidden': 'true' })
            .children(Icon(h, 'box', 'l')),
          h.div
            .class('login-head')
            .children(
              h.h1.children('Sign in to Platform'),
              h.p.children('Members sign in with their GitHub account.'),
            ),
          denied === undefined
            ? null
            : Flash(h, {
                tone: 'warn',
                alert: true,
                children: [
                  `@${denied} isn’t a member. Members are listed in `,
                  h.code.class('mono').children('platform.config.ts'),
                  '.',
                ],
              }),
          h.a
            .class('btn login-button')
            .attrs({
              'data-variant': 'primary',
              href: `/auth/github/login?redirect=${encodeURIComponent(redirect)}`,
              // The server's, not a console page: a full page load (see `Link`'s `server`).
              rel: 'external',
              'aria-label': 'Sign in with GitHub',
            })
            .children(githubMark(h), 'Sign in with GitHub'),
        ),
        h.p
          .class('login-note')
          .children(
            'Agents and scripts use the CLI instead: ',
            h.code.class('mono').children('plat login'),
            ' signs in with your GitHub CLI token. The guide is at ',
            Link(h, '/llms.txt', { server: true }).children('/llms.txt'),
            '.',
          ),
      ),
    );
  },
});
