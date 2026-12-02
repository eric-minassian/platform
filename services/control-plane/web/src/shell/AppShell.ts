/**
 * The signed-in console, a toolbar workspace: the navigation on the canvas,
 * the toolbar over the page, and a drawer for alerts and help. The frame and
 * the page render while the session is still being read, so they load side by
 * side; the API answers 401 for anyone signed out, and the client sends them
 * to sign in. If the session can't be read at all, nothing else would load
 * either, so the console says it can't reach the platform, with Retry.
 */
import { Effect, Schema, Stream } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Subscription, UiSchema } from 'effect/ui';
import { Html, HtmlSubscription } from 'effect/ui/html';
import { failureMessage, failureOf } from '#domain/errors';
import { ApiActivity, ApiStatus, IDLE_STATUS } from '../api/ApiActivity.ts';
import { RetryReads } from '../queries/refresh.ts';
import { GetMe } from '../queries/session.ts';
import { AppRoute, isTimed } from '../routes.ts';
import { Icon } from '../ui/Icon.ts';
import { Button } from '../ui/parts.ts';
import { pageChrome } from './chrome.ts';
import { CommandPalette } from './CommandPalette.ts';
import { ConsoleKey, ConsoleMessage } from './ConsoleKey.ts';
import { AlertsDrawer, HelpDrawer } from './Drawers.ts';
import { Navigation, Remembered } from './Navigation.ts';
import { Drawer, Toolbar } from './Toolbar.ts';

const AppShellMessage = UiSchema.TaggedEnum({
  ChangedApiStatus: { status: ApiStatus },
  ChangedNarrow: { narrow: Schema.Boolean },
  ChangedPhone: { phone: Schema.Boolean },
  PressedFoldNav: {},
  PressedSearch: {},
  RequestedToggleNav: {},
  RequestedDrawer: { drawer: Drawer },
  RequestedCloseDrawer: {},
  RequestedClosePalette: {},
  ClickedSheetBackdrop: {},
  NavigatedFromNav: {},
  ClickedRetry: {},
});

const AppShellDef = Html.component({
  name: 'AppShell',
  props: Schema.Struct({
    route: AppRoute,
    /** The pages this browser remembered of each app/stage when the console loaded. */
    pages: Remembered,
  }),
  model: Schema.Struct({
    status: ApiStatus,
    /** The window is narrower than 1200px: the navigation folds unless the viewer chose otherwise. */
    narrow: Schema.Boolean,
    phone: Schema.Boolean,
    /** On a phone, the navigation is a sheet over the page. */
    sheet: Schema.Boolean,
    drawer: Schema.NullOr(Drawer),
    palette: Schema.Boolean,
  }),
  message: AppShellMessage,
  slots: ['page'],
  reads: { prefs: ConsoleKey },
  queries: { me: { query: GetMe, args: () => ({}) } },
  restore: (model) => ({ ...model, status: IDLE_STATUS, sheet: false, palette: false }),
});

/** ⌘B and the toolbar's toggle: on a phone the sheet opens; elsewhere the navigation folds or unfolds. */
const toggleNav = AppShellDef.update(($) => {
  if ($.model.phone) return $.evolve({ sheet: (open) => !open });
  const prefs = $.reads.prefs;
  const folded = prefs.nav === 'auto' ? $.model.narrow : prefs.nav === 'folded';
  return $.send(
    ConsoleKey,
    ConsoleMessage.ChangedPrefs({ prefs: { ...prefs, nav: folded ? 'open' : 'folded' } }),
  );
});

export const AppShell = AppShellDef.make({
  init: () => ({
    status: IDLE_STATUS,
    narrow: false,
    phone: false,
    sheet: false,
    drawer: null,
    palette: false,
  }),
  update: {
    ChangedApiStatus: ($, { status }) => $.evolve({ status }),
    ChangedNarrow: ($, { narrow }) => $.evolve({ narrow }),
    ChangedPhone: ($, { phone }) => $.evolve({ phone, sheet: false }),
    PressedFoldNav: toggleNav,
    RequestedToggleNav: toggleNav,
    PressedSearch: ($) => $.evolve({ palette: (open) => !open, sheet: false }),
    RequestedClosePalette: ($) => $.evolve({ palette: false }),
    RequestedDrawer: ($, { drawer }) => $.evolve({ drawer: (open) => (open === drawer ? null : drawer) }),
    RequestedCloseDrawer: ($) => $.evolve({ drawer: null }),
    ClickedSheetBackdrop: ($) => $.evolve({ sheet: false }),
    NavigatedFromNav: ($) => $.evolve({ sheet: false }),
    ClickedRetry: ($) => $.run(RetryReads.make()),
  },
  subscriptions: ({ props }) => [
    Subscription.make(
      'api-status',
      Stream.unwrap(Effect.map(ApiActivity, (activity) => activity.changes)).pipe(
        Stream.map((status) => AppShellMessage.ChangedApiStatus({ status })),
      ),
    ),
    // Another page is drawn: the last page's failed reads no longer speak for what's on screen.
    Subscription.make('forget-failures', AppRoute.printPath(props.route), () =>
      Stream.fromEffectDrain(ApiActivity.use((activity) => activity.forget)),
    ),
    HtmlSubscription.onMediaQuery('(max-width: 1199px)', (narrow) =>
      AppShellMessage.ChangedNarrow({ narrow }),
    ),
    HtmlSubscription.onMediaQuery('(max-width: 767px)', (phone) => AppShellMessage.ChangedPhone({ phone })),
    HtmlSubscription.shortcuts([
      { key: 'k', mod: true, whileTyping: true, message: AppShellMessage.PressedSearch() },
      { key: 'b', mod: true, message: AppShellMessage.PressedFoldNav() },
    ]),
  ],
  view: (h, model) => {
    const { route } = h.props;
    const me = h.queries.me;
    // The session couldn't be read, and not because it ended: nothing else would load either.
    const failure = failureOf(me);
    if (AsyncResult.isFailure(me) && failure?.kind !== 'unauthenticated') {
      return bootError(h, failure === undefined ? "The session couldn't be read." : failureMessage(failure));
    }
    const prefs = h.reads.prefs;
    // On a phone the navigation is a sheet, always at full width.
    const folded = !model.phone && (prefs.nav === 'auto' ? model.narrow : prefs.nav === 'folded');
    const chrome = pageChrome(route);
    return h.div
      .class('shell')
      .attrs({ 'data-nav': folded ? 'folded' : 'open', 'data-sheet': model.sheet ? 'nav' : undefined })
      .children(
        h.a
          .class('sr-only focus:not-sr-only focus:fixed focus:top-3 focus:left-3 focus:z-50 btn')
          .attr('href', '#main')
          .children('Skip to content'),
        Navigation(h, {
          key: 'nav',
          props: { route, folded, initialPages: h.props.pages },
          onEmit: {
            Navigated: () => AppShellMessage.NavigatedFromNav(),
          },
        }),
        h.div.class('nav-sheet-backdrop').on('click', AppShellMessage.ClickedSheetBackdrop()),
        h.div.class('main').children(
          Toolbar(h, {
            key: 'toolbar',
            props: {
              route,
              drawer: model.drawer,
              status: model.status,
              timed: chrome.timed && isTimed(route),
              ...(chrome.atLeast === undefined ? {} : { atLeast: chrome.atLeast }),
            },
            onEmit: {
              RequestedToggleNav: () => AppShellMessage.RequestedToggleNav(),
              RequestedSearch: () => AppShellMessage.PressedSearch(),
              RequestedDrawer: ({ drawer }) => AppShellMessage.RequestedDrawer({ drawer }),
            },
          }),
          h.main.id('main').class('content').attr('tabindex', '-1').children(h.slots.page),
        ),
        model.drawer === 'alerts'
          ? AlertsDrawer(h, {
              key: 'alerts',
              props: { route },
              onEmit: { RequestedClose: () => AppShellMessage.RequestedCloseDrawer() },
            })
          : model.drawer === 'help'
            ? HelpDrawer(h, {
                key: 'help',
                onEmit: { RequestedClose: () => AppShellMessage.RequestedCloseDrawer() },
              })
            : null,
        CommandPalette(h, {
          key: 'palette',
          props: { open: model.palette, route },
          onEmit: { RequestedClose: () => AppShellMessage.RequestedClosePalette() },
        }),
      );
  },
});

/** The session couldn't be read: nothing else would load either. */
const bootError = (h: Html.H<typeof AppShellMessage.Type>, message: string) =>
  h.div
    .class('grid h-dvh place-items-center bg-[var(--canvas)] p-4')
    .children(
      h.div
        .class('grid max-w-sm justify-items-center gap-1 text-center')
        .children(
          h.div
            .class('mb-5 flex items-center gap-2 font-semibold text-[var(--heading)]')
            .children(Icon(h, 'mark', 'l'), 'Platform'),
          h.h1.class('t-heading-m').children("Can't reach the platform"),
          h.p.class('t-secondary text-pretty').attr('role', 'alert').children(message),
          Button(h, { icon: 'refresh' })
            .class('mt-4')
            .on('click', AppShellMessage.ClickedRetry())
            .children('Retry'),
        ),
    );
