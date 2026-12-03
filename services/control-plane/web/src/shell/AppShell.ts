/**
 * The signed-in console, a workspace: the sidebar on the canvas (resizable by
 * its edge, foldable to a rail), the page on a panel inset beside it with the
 * top bar over it, and a drawer for alerts and help. On a phone the sidebar is
 * a sheet and a bar at the bottom holds the main destinations. The frame and
 * the page render while the session is still being read, so they load side by
 * side; the API answers 401 for anyone signed out, and the client sends them
 * to sign in. If the session can't be read at all, nothing else would load
 * either, so the console says it can't reach the platform, with Retry.
 */
import { Effect, Queue, Schema, Stream } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Mount, Subscription, UiSchema } from 'effect/ui';
import { Html, HtmlSubscription } from 'effect/ui/html';
import { failureMessage, failureOf } from '#domain/errors';
import { navTagOf, sectionOf } from '#domain/nav';
import { NAV_WIDTH } from '#domain/prefs';
import { ApiActivity, ApiStatus, IDLE_STATUS } from '../api/ApiActivity.ts';
import { appsHref, hereOf, orgsHref, pageHref, platformHref } from '../links.ts';
import { RetryReads } from '../queries/refresh.ts';
import { GetMe } from '../queries/session.ts';
import { AppRoute, isAppPage, isTimed } from '../routes.ts';
import { Icon, type IconName } from '../ui/Icon.ts';
import { Button } from '../ui/parts.ts';
import { pageChrome } from './chrome.ts';
import { CommandPalette } from './CommandPalette.ts';
import { ConsoleKey, ConsoleMessage } from './ConsoleKey.ts';
import { AlertsDrawer, HelpDrawer } from './Drawers.ts';
import { Navigation } from './Navigation.ts';
import { Remembered } from './stagePages.ts';
import { Drawer, Toolbar } from './Toolbar.ts';

/** Follows a drag of the sidebar's edge: the width it asks for, and whether the drag is over. */
const DragNavEdge = Mount.makeStream('DragNavEdge', { args: {} }, (handle: HTMLElement) =>
  Stream.callback<{ readonly width: number; readonly done: boolean }>((queue) =>
    Effect.gen(function* () {
      const onDown = (down: PointerEvent) => {
        const nav = handle.previousElementSibling;
        if (!(nav instanceof HTMLElement) || down.button !== 0) return;
        down.preventDefault();
        handle.setPointerCapture(down.pointerId);
        const start = down.clientX;
        const width = nav.offsetWidth;
        const at = (x: number) =>
          Math.round(Math.min(NAV_WIDTH.max, Math.max(NAV_WIDTH.min, width + x - start)));
        const onMove = (move: PointerEvent) =>
          Queue.offerUnsafe(queue, { width: at(move.clientX), done: false });
        const onUp = (up: PointerEvent) => {
          handle.removeEventListener('pointermove', onMove);
          handle.removeEventListener('pointerup', onUp);
          Queue.offerUnsafe(queue, { width: at(up.clientX), done: true });
        };
        handle.addEventListener('pointermove', onMove);
        handle.addEventListener('pointerup', onUp);
      };
      handle.addEventListener('pointerdown', onDown);
      yield* Effect.addFinalizer(() => Effect.sync(() => handle.removeEventListener('pointerdown', onDown)));
    }),
  ),
);

const AppShellMessage = UiSchema.TaggedEnum({
  ChangedApiStatus: { status: ApiStatus },
  DraggedNavEdge: { width: Schema.Finite, done: Schema.Boolean },
  PressedNavEdgeKey: { key: Schema.String },
  ClickedMore: {},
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
    /** The sidebar's width while its edge is dragged; saved when the drag ends. */
    dragWidth: Schema.NullOr(Schema.Finite),
  }),
  message: AppShellMessage,
  slots: ['page'],
  reads: { prefs: ConsoleKey },
  queries: { me: { query: GetMe, args: () => ({}) } },
  restore: (model) => ({ ...model, status: IDLE_STATUS, sheet: false, palette: false, dragWidth: null }),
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
    dragWidth: null,
  }),
  update: {
    ChangedApiStatus: ($, { status }) => $.evolve({ status }),
    DraggedNavEdge: ($, { width, done }) =>
      done
        ? $.evolve({ dragWidth: null }).send(
            ConsoleKey,
            ConsoleMessage.ChangedPrefs({ prefs: { ...$.reads.prefs, navWidth: width } }),
          )
        : $.evolve({ dragWidth: width }),
    PressedNavEdgeKey: ($, { key }) => {
      const step = key === 'ArrowRight' ? 16 : key === 'ArrowLeft' ? -16 : 0;
      const navWidth = Math.min(NAV_WIDTH.max, Math.max(NAV_WIDTH.min, $.reads.prefs.navWidth + step));
      return step === 0
        ? $.model
        : $.send(ConsoleKey, ConsoleMessage.ChangedPrefs({ prefs: { ...$.reads.prefs, navWidth } }));
    },
    ClickedMore: ($) => $.evolve({ sheet: (open) => !open }),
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
    const width = model.dragWidth ?? prefs.navWidth;
    return h.div
      .class('shell')
      .attrs({
        'data-nav': folded ? 'folded' : 'open',
        'data-sheet': model.sheet ? 'nav' : undefined,
        'data-resizing': model.dragWidth === null ? undefined : '',
      })
      .style({ '--nav-open-width': `${width}px` })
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
            RequestedSearch: () => AppShellMessage.PressedSearch(),
          },
        }),
        folded || model.phone
          ? null
          : h.div
              .key('nav-edge')
              .class('nav-edge')
              .attrs({
                role: 'separator',
                tabindex: '0',
                'aria-orientation': 'vertical',
                'aria-label': 'Resize the navigation',
                'aria-valuemin': String(NAV_WIDTH.min),
                'aria-valuemax': String(NAV_WIDTH.max),
                'aria-valuenow': String(width),
              })
              .on(
                'keydown',
                ({ key }) =>
                  key === 'ArrowLeft' || key === 'ArrowRight'
                    ? AppShellMessage.PressedNavEdgeKey({ key })
                    : undefined,
                { preventDefault: true },
              )
              .onMount(DragNavEdge().pipe(Mount.map((drag) => AppShellMessage.DraggedNavEdge(drag)))),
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
        model.phone
          ? bottomBar(h, route, model.sheet, AsyncResult.isSuccess(me) && me.value.role === 'admin')
          : null,
        CommandPalette(h, {
          key: 'palette',
          props: { open: model.palette, route },
          onEmit: { RequestedClose: () => AppShellMessage.RequestedClosePalette() },
        }),
      );
  },
});

/** A phone's bar of destinations: the app's busiest, and More for the rest (the sidebar, as a sheet). */
const bottomBar = (
  h: Html.H<typeof AppShellMessage.Type>,
  route: AppRoute,
  sheet: boolean,
  admin: boolean,
) => {
  const here = hereOf(route);
  const item = (key: string, label: string, icon: IconName, href: string, current: boolean) =>
    h.a
      .key(key)
      .class('bottom-item')
      .attrs({ href, 'aria-current': current && !sheet ? 'page' : undefined })
      .on('click', AppShellMessage.NavigatedFromNav())
      .children(Icon(h, icon), h.span.children(label));
  const more = (label: string, icon: IconName, message: typeof AppShellMessage.Type, expanded?: boolean) =>
    h.button
      .key(label)
      .class('bottom-item')
      .attrs({
        type: 'button',
        'aria-expanded': expanded === undefined ? undefined : expanded ? 'true' : 'false',
      })
      .on('click', message)
      .children(Icon(h, icon), h.span.children(label));
  if (isAppPage(route)) {
    const app = route.params.app;
    const tag = navTagOf(route._tag);
    const section = sectionOf(route._tag)?.id;
    return h.nav
      .class('bottom-bar')
      .attr('aria-label', 'Sections')
      .children(
        item('overview', 'Overview', 'grid-view', pageHref(app, 'Overview', here), tag === 'Overview'),
        item('deployments', 'Deploys', 'layers', pageHref(app, 'Deployments', here), tag === 'Deployments'),
        item('logs', 'Logs', 'logs', pageHref(app, 'Logs', here), tag === 'Logs'),
        item('observe', 'Observe', 'activity', pageHref(app, 'Traces', here), section === 'observability'),
        more('More', 'menu', AppShellMessage.ClickedMore(), sheet),
      );
  }
  return h.nav
    .class('bottom-bar')
    .attr('aria-label', 'Sections')
    .children(
      item('apps', 'Apps', 'grid-view', appsHref(here), route._tag === 'Apps'),
      item('orgs', 'Orgs', 'group', orgsHref(here), route._tag === 'Orgs' || route._tag === 'Org'),
      admin ? item('platform', 'Platform', 'security', platformHref(here), route._tag === 'Platform') : null,
      more('Search', 'search', AppShellMessage.PressedSearch()),
    );
};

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
