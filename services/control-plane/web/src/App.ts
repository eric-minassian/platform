/**
 * The console's root: the route in the Model (every navigation is a message), the viewer's
 * preferences, and either the sign-in page or the console itself, each from a chunk of its own.
 */
import { Schema } from 'effect';
import { Command, Component, Head, Router, UiSchema } from 'effect/ui';
import { Html, HtmlHead } from 'effect/ui/html';
import { Prefs } from '#domain/prefs';
import { LoginPage } from './pages/index.ts';
import { AppRoute, movedTo } from './routes.ts';
import { SHELL_CODE } from './shell/code.ts';
import { ConsoleProvider } from './shell/ConsoleProvider.ts';
import { Remembered } from './shell/stagePages.ts';
import { Viewport } from './shell/viewport.ts';

const SignedIn = Component.lazy('SignedIn', () => SHELL_CODE.SignedIn().then((m) => m.SignedIn));

export const AppMessage = UiSchema.TaggedEnum({
  ChangedRoute: { route: AppRoute },
});

/** An old address that named a list's row draws the row's page, whose address replaces it. */
const replaceMoved = (to: AppRoute) => Router.replace(AppRoute, to).pipe(Command.asNoop);

export const App = Html.component({
  name: 'App',
  // The root's route arrives as a seed; each later one comes from the Router subscription.
  // `pages` and `viewport`: what this browser remembered, and the window, as the entry mounted the console.
  props: Schema.Struct({ route: AppRoute, prefs: Prefs, pages: Remembered, viewport: Viewport }),
  model: Schema.Struct({ route: AppRoute }),
  message: AppMessage,
}).make({
  init: ($) => {
    const route = movedTo($.props.route);
    return route === $.props.route ? { route } : $.set({ route }).run(replaceMoved(route));
  },
  update: {
    ChangedRoute: ($, { route }) => {
      const to = movedTo(route);
      return to === route ? $.evolve({ route }) : $.evolve({ route: to }).run(replaceMoved(to));
    },
  },
  subscriptions: ({ model }) => [
    Router.subscription(AppRoute, model.route, (route) => AppMessage.ChangedRoute({ route })),
  ],
  head: () => [
    Head.titleTemplate((title) => (title === 'Platform' ? title : `${title} · Platform`)),
    HtmlHead.lang('en'),
  ],
  view: (h, { route }) =>
    ConsoleProvider(h, {
      props: { initialPrefs: h.props.prefs },
      view: () =>
        route._tag === 'Login'
          ? LoginPage(h, { key: 'login', props: { route } })
          : SignedIn(h, {
              key: 'signed-in',
              props: { route, pages: h.props.pages, viewport: h.props.viewport },
            }),
    }),
});
