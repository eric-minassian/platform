/**
 * The signed-in console, a workspace: the sidebar on the canvas (resizable by
 * its edge, foldable to a rail), the page on a panel inset beside it with the
 * top bar over it, and a drawer for alerts and help. On a phone the sidebar is
 * a sheet and a bar at the bottom holds the main destinations. The frame and
 * the page render while the session is still being read, so they load side by
 * side; the API answers 401 for anyone signed out, and the client sends them
 * to sign in. If the session fails before the platform has answered anything,
 * nothing else would load either: a screen of its own says so, with Retry. Once
 * anything has answered, the page may be showing it, so the shell stays, and
 * the account at the sidebar's foot says the session couldn't be read.
 */
import { Effect, Option, Queue, Schema, Stream } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, Component, Mount, Subscription, UiSchema } from 'effect/ui';
import { Html, HtmlSubscription } from 'effect/ui/html';
import { failureMessage, failureOf } from '#domain/errors';
import { navTagOf, sectionOf } from '#domain/nav';
import { NAV_WIDTH } from '#domain/prefs';
import { ApiActivity, ApiStatus, IDLE_STATUS } from '../api/ApiActivity.ts';
import { isUnreadable } from '../api/ConsoleClient.ts';
import { appsHref, hereOf, orgsHref, pageHref, platformHref } from '../links.ts';
import { GetAppSummary } from '../queries/apps.ts';
import { RetryReads } from '../queries/refresh.ts';
import { GetMe } from '../queries/session.ts';
import { AppRoute, isAppPage, isTimed } from '../routes.ts';
import { ReloadConsole } from '../ui/ErrorState.ts';
import { Icon, type IconName } from '../ui/Icon.ts';
import { Button } from '../ui/parts.ts';
import { pageChrome } from './chrome.ts';
import { CommandPalette } from './CommandPalette.ts';
import { ConsoleKey, ConsoleMessage } from './ConsoleKey.ts';
import { AlertsDrawer, HelpDrawer } from './Drawers.ts';
import { focusBack } from './focus.ts';
import { Navigation } from './Navigation.ts';
import { isUnknownApp, Remembered } from './stagePages.ts';
import { Drawer, Toolbar } from './Toolbar.ts';
import { NARROW, PHONE, Viewport } from './viewport.ts';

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

/**
 * Places focus that a navigation dropped, while the navigation settles: from the commit until the
 * first key or press, the next navigation, or ten seconds. The router resets focus to the top of the
 * document when it's still on the followed link, as a page load would, and focus on anything the
 * last page drew falls to the body with it; either way the next Tab would start over at "Skip to
 * content". Instead, a link `followed` from outside the page (the sidebar, the bottom bar) keeps it,
 * so the reader goes on through them. Failing that, a new page's heading takes it (focusable by
 * script only, and drawn with no ring), which a screen reader reads out as where you are. Focus
 * that's still somewhere real (the toolbar's Search after the palette closed, a dialog the new page
 * opened) stays.
 */
const settleFocus = (main: HTMLElement, newPage: boolean, followed: HTMLAnchorElement | undefined) =>
  Effect.callback<void>((resume) => {
    const document = main.ownerDocument;
    const place = () => {
      const active = document.activeElement;
      if (active !== null && active !== document.body && active !== main && active.isConnected) return;
      // The phone's sheet goes inert as it closes: a link in it can't take focus, so the heading does.
      if (followed?.isConnected) {
        followed.focus({ preventScroll: true });
        if (document.activeElement === followed) return;
      }
      const heading = newPage ? main.querySelector('h1') : null;
      if (heading === null) return;
      heading.setAttribute('tabindex', '-1');
      heading.focus({ preventScroll: true });
    };
    // The router moves focus once the navigation settles, and a closing dialog gives it back as it
    // goes: look again after each of those, and as the page draws.
    let pending: ReturnType<typeof setTimeout> | undefined;
    const placeSoon = () => {
      clearTimeout(pending);
      pending = setTimeout(place, 0);
    };
    const observer = new MutationObserver(place);
    const stop = () => {
      cleanup();
      resume(Effect.void);
    };
    const cleanup = () => {
      observer.disconnect();
      clearTimeout(pending);
      document.removeEventListener('focusout', placeSoon, true);
      document.removeEventListener('keydown', stop, true);
      document.removeEventListener('pointerdown', stop, true);
    };
    observer.observe(document.body, { childList: true, subtree: true });
    document.addEventListener('focusout', placeSoon, true);
    document.addEventListener('keydown', stop, true);
    document.addEventListener('pointerdown', stop, true);
    place();
    return Effect.sync(cleanup);
  }).pipe(Effect.timeoutOption('10 seconds'));

/**
 * Settles focus after each navigation the console didn't open on (`settleFocus`). Pages are keyed by
 * path: within a page (a filter, a row's inspector, the range) the page places focus itself, and
 * only a followed link gets it back; the heading takes it only on a new page. The router has reset
 * focus before a change gets here, so the link is the last one clicked (Enter clicks too) outside
 * the page, when it leads where the console now is.
 */
const SettleFocus = Mount.make(
  'SettleFocus',
  { args: { path: Schema.String, url: Schema.String } },
  (main: HTMLElement, initial, changes) => {
    const document = main.ownerDocument;
    let clicked: HTMLAnchorElement | undefined;
    const onClick = (event: MouseEvent) => {
      const link = event.target instanceof Element ? event.target.closest('a[href]') : null;
      clicked = link instanceof HTMLAnchorElement && !main.contains(link) ? link : undefined;
    };
    const followedTo = (url: string) => {
      const link = clicked;
      clicked = undefined;
      return link !== undefined && link.pathname + link.search === url ? link : undefined;
    };
    return Effect.sync(() => document.addEventListener('click', onClick, true)).pipe(
      Effect.andThen(
        changes.pipe(
          Stream.drop(1),
          Stream.mapAccum(
            () => initial.path,
            (last, next) => [next.path, [{ url: next.url, newPage: next.path !== last }]] as const,
          ),
          Stream.switchMap(({ url, newPage }) =>
            Stream.fromEffect(Effect.suspend(() => settleFocus(main, newPage, followedTo(url)))),
          ),
          Stream.runDrain,
        ),
      ),
      Effect.ensuring(Effect.sync(() => document.removeEventListener('click', onClick, true))),
      Effect.as(Component.noop),
    );
  },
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
  /** A drawer asked to close: only that one closes, so a press on the other's button opens it. */
  RequestedCloseDrawer: { drawer: Drawer },
  RequestedClosePalette: {},
  ClickedSheetBackdrop: {},
  /** Escape, or Android's back gesture, in the phone's sheet. */
  RequestedCloseSheet: {},
  /** A link (or the switcher) was followed from the navigation; `leaves`: to another page. */
  NavigatedFromNav: { leaves: Schema.Boolean },
  ClickedRetry: {},
  ClickedReload: {},
  /** The session's read failed, with nothing of it read before. */
  FailedSession: {},
  LoadedSession: {},
});

const AppShellDef = Html.component({
  name: 'AppShell',
  props: Schema.Struct({
    route: AppRoute,
    /** The pages this browser remembered of each app/stage when the console loaded. */
    pages: Remembered,
    /** The window's breakpoints as the console mounted: the layout until the media queries answer. */
    viewport: Viewport,
  }),
  model: Schema.Struct({
    status: ApiStatus,
    /**
     * The window is narrower than 1200px: the navigation folds unless the viewer chose otherwise.
     * `null` until its media query answers (`layoutOf`).
     */
    narrow: Schema.NullOr(Schema.Boolean),
    phone: Schema.NullOr(Schema.Boolean),
    /** On a phone, the navigation is a sheet over the page. */
    sheet: Schema.Boolean,
    /**
     * As the sheet closes, focus goes back to More; not when a link it followed leads to another
     * page, where the page's heading takes it (`settleFocus`).
     */
    sheetReturn: Schema.Boolean,
    drawer: Schema.NullOr(Drawer),
    palette: Schema.Boolean,
    /** The palette was opened from the phone's sheet, whose Search goes as it closes: focus goes back to More. */
    paletteFromSheet: Schema.Boolean,
    /** The sidebar's width while its edge is dragged; saved when the drag ends. */
    dragWidth: Schema.NullOr(Schema.Finite),
    /**
     * The session failed before the platform answered anything: the console says so on a screen of
     * its own until a read of the session answers. Decided once, as the failure lands, so a read
     * that answers after it doesn't bring the shell back, nor one that failed first take it away.
     */
    boot: Schema.Boolean,
  }),
  message: AppShellMessage,
  slots: ['page'],
  reads: { prefs: ConsoleKey },
  queries: {
    me: {
      query: GetMe,
      args: () => ({}),
      onChange: (me) =>
        AsyncResult.isSuccess(me)
          ? AppShellMessage.LoadedSession()
          : AsyncResult.isFailure(me) &&
              Option.isNone(AsyncResult.value(me)) &&
              failureOf(me)?.kind !== 'unauthenticated'
            ? AppShellMessage.FailedSession()
            : undefined,
    },
    summary: {
      query: GetAppSummary,
      args: ({ props }) => (isAppPage(props.route) ? { app: props.route.params.app } : undefined),
    },
  },
  // A reload may be in a window of another width: its first frame takes the entry's reading.
  restore: (model) => ({
    ...model,
    narrow: null,
    phone: null,
    status: IDLE_STATUS,
    sheet: false,
    sheetReturn: true,
    palette: false,
    paletteFromSheet: false,
    dragWidth: null,
  }),
});

/**
 * The window's breakpoints: as its media queries last answered, or until they have (once
 * subscriptions start, after the first frame), as the entry read them (`viewport.ts`).
 */
const layoutOf = (
  model: { readonly narrow: boolean | null; readonly phone: boolean | null },
  { viewport }: { readonly viewport: Viewport },
): Viewport => ({ narrow: model.narrow ?? viewport.narrow, phone: model.phone ?? viewport.phone });

/** ⌘B and the toolbar's toggle: on a phone the sheet opens; elsewhere the navigation folds or unfolds. */
const toggleNav = AppShellDef.update(($) => {
  const { narrow, phone } = layoutOf($.model, $.props);
  if (phone) return $.evolve({ sheet: (open) => !open, sheetReturn: true });
  const prefs = $.reads.prefs;
  const folded = prefs.nav === 'auto' ? narrow : prefs.nav === 'folded';
  return $.send(
    ConsoleKey,
    ConsoleMessage.ChangedPrefs({ prefs: { ...prefs, nav: folded ? 'open' : 'folded' } }),
  );
});

/**
 * Focus to the element with this id once what closed has let it go (`focusBack`). The palette
 * gives focus back to what opened it, and when that was Search in the phone's sheet, it has gone
 * with the sheet: More takes it instead.
 */
const FocusBack = Command.make('FocusBack', { args: { id: Schema.String } }, ({ id }) =>
  Effect.suspend(() =>
    globalThis.document === undefined
      ? Effect.void
      : focusBack(globalThis.document, () => globalThis.document.getElementById(id)),
  ),
);

const closePalette = AppShellDef.update(($) =>
  $.model.paletteFromSheet
    ? $.evolve({ palette: false, paletteFromSheet: false }).run(
        FocusBack.make({ id: MORE_ID }).pipe(Command.asNoop),
      )
    : $.evolve({ palette: false }),
);

export const AppShell = AppShellDef.make({
  init: () => ({
    status: IDLE_STATUS,
    narrow: null,
    phone: null,
    sheet: false,
    sheetReturn: true,
    drawer: null,
    palette: false,
    paletteFromSheet: false,
    dragWidth: null,
    boot: false,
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
    ClickedMore: ($) => $.evolve({ sheet: (open) => !open, sheetReturn: true }),
    ChangedNarrow: ($, { narrow }) => $.evolve({ narrow }),
    ChangedPhone: ($, { phone }) => $.evolve({ phone, sheet: false }),
    PressedFoldNav: toggleNav,
    RequestedToggleNav: toggleNav,
    PressedSearch: ($, message) =>
      $.model.palette
        ? closePalette($, message)
        : $.evolve({
            palette: true,
            paletteFromSheet: layoutOf($.model, $.props).phone && $.model.sheet,
            sheet: false,
            sheetReturn: true,
          }),
    RequestedClosePalette: closePalette,
    RequestedDrawer: ($, { drawer }) => $.evolve({ drawer: (open) => (open === drawer ? null : drawer) }),
    RequestedCloseDrawer: ($, { drawer }) => $.evolve({ drawer: (open) => (open === drawer ? null : open) }),
    ClickedSheetBackdrop: ($) => $.evolve({ sheet: false, sheetReturn: true }),
    RequestedCloseSheet: ($) => $.evolve({ sheet: false, sheetReturn: true }),
    NavigatedFromNav: ($, { leaves }) => $.evolve({ sheet: false, sheetReturn: !leaves }),
    ClickedRetry: ($) => $.run(RetryReads.make()),
    ClickedReload: ($) => $.run(ReloadConsole.make().pipe(Command.asNoop)),
    FailedSession: ($) => ($.model.status.reached || $.model.boot ? $.model : $.evolve({ boot: true })),
    LoadedSession: ($) => ($.model.boot ? $.evolve({ boot: false }) : $.model),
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
    HtmlSubscription.onMediaQuery(NARROW, (narrow) => AppShellMessage.ChangedNarrow({ narrow })),
    HtmlSubscription.onMediaQuery(PHONE, (phone) => AppShellMessage.ChangedPhone({ phone })),
    HtmlSubscription.shortcuts([
      { key: 'k', mod: true, whileTyping: true, message: AppShellMessage.PressedSearch() },
      { key: 'b', mod: true, message: AppShellMessage.PressedFoldNav() },
    ]),
  ],
  view: (h, model) => {
    const { route } = h.props;
    const me = h.queries.me;
    const failure = failureOf(me);
    if (model.boot && AsyncResult.isFailure(me)) {
      return bootError(h, {
        // Only a request nothing answered failed to reach the platform; any answer came from it.
        title: failure?.kind === 'unreachable' ? "Can't reach the platform" : "Couldn't load the session",
        message: failure === undefined ? 'The console ran into a problem.' : failureMessage(failure),
        reload: isUnreadable(failure),
      });
    }
    const prefs = h.reads.prefs;
    const { narrow, phone } = layoutOf(model, h.props);
    // On a phone the navigation is a sheet, always at full width.
    const folded = !phone && (prefs.nav === 'auto' ? narrow : prefs.nav === 'folded');
    const chrome = pageChrome(route);
    const width = model.dragWidth ?? prefs.navWidth;
    // The open sheet is modal: what's behind it takes no focus, and isn't read, until it closes.
    const behindSheet = phone && model.sheet ? '' : undefined;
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
          .attrs({ href: '#main', inert: behindSheet })
          .children('Skip to content'),
        Navigation(h, {
          key: 'nav',
          props: {
            route,
            folded,
            sheet: phone ? { open: model.sheet, returnFocus: model.sheetReturn, to: MORE_ID } : null,
            initialPages: h.props.pages,
          },
          onEmit: {
            Navigated: ({ leaves }) => AppShellMessage.NavigatedFromNav({ leaves }),
            RequestedSearch: () => AppShellMessage.PressedSearch(),
            RequestedCloseSheet: () => AppShellMessage.RequestedCloseSheet(),
          },
        }),
        folded || phone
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
        h.div
          .class('main')
          .attr('inert', behindSheet)
          .children(
            Toolbar(h, {
              key: 'toolbar',
              props: {
                route,
                drawer: model.drawer,
                status: model.status,
                timed: chrome.timed && isTimed(route),
                pages: h.props.pages,
              },
              onEmit: {
                RequestedToggleNav: () => AppShellMessage.RequestedToggleNav(),
                RequestedSearch: () => AppShellMessage.PressedSearch(),
                RequestedDrawer: ({ drawer }) => AppShellMessage.RequestedDrawer({ drawer }),
              },
            }),
            h.main
              .id('main')
              .class('content')
              .attr('tabindex', '-1')
              .onMount(SettleFocus({ path: AppRoute.printPath(route), url: AppRoute.print(route) }))
              .children(h.slots.page),
          ),
        AlertsDrawer(h, {
          key: 'alerts',
          props: { route, open: model.drawer === 'alerts' },
          onEmit: { RequestedClose: () => AppShellMessage.RequestedCloseDrawer({ drawer: 'alerts' }) },
        }),
        HelpDrawer(h, {
          key: 'help',
          props: { open: model.drawer === 'help' },
          onEmit: { RequestedClose: () => AppShellMessage.RequestedCloseDrawer({ drawer: 'help' }) },
        }),
        phone
          ? bottomBar(
              h,
              route,
              isUnknownApp(route, h.queries.summary),
              model.sheet,
              Option.match(AsyncResult.value(me), {
                onSome: (session) => session.role === 'admin',
                // A session that couldn't be read gives no Platform; one being read holds its place.
                onNone: () => (AsyncResult.isFailure(me) ? false : undefined),
              }),
            ).attr('inert', behindSheet)
          : null,
        CommandPalette(h, {
          key: 'palette',
          props: { open: model.palette, route, compact: phone },
          onEmit: { RequestedClose: () => AppShellMessage.RequestedClosePalette() },
        }),
      );
  },
});

/** The id of a phone's More, which focus goes back to as the sheet it opened closes. */
const MORE_ID = 'nav-more';

/**
 * A phone's bar of destinations: the app's busiest, and More for the rest (the sidebar, as a sheet).
 * `admin`: whether the viewer gets Platform, `undefined` until the session says.
 */
const bottomBar = (
  h: Html.H<typeof AppShellMessage.Type>,
  route: AppRoute,
  unknownApp: boolean,
  sheet: boolean,
  admin: boolean | undefined,
) => {
  const here = hereOf(route);
  const item = (key: string, label: string, icon: IconName, href: string, current: boolean) =>
    h.a
      .key(key)
      .class('bottom-item')
      .attrs({ href, 'aria-current': current && !sheet ? 'page' : undefined })
      .on('click', AppShellMessage.NavigatedFromNav({ leaves: true }))
      .children(Icon(h, icon), h.span.children(label));
  const more = (label: string, icon: IconName, message: typeof AppShellMessage.Type, expanded?: boolean) =>
    h.button
      .key(label)
      .class('bottom-item')
      .attrs({
        type: 'button',
        id: expanded === undefined ? undefined : MORE_ID,
        'aria-expanded': expanded === undefined ? undefined : expanded ? 'true' : 'false',
      })
      .on('click', message)
      .children(Icon(h, icon), h.span.children(label));
  if (isAppPage(route) && !unknownApp) {
    const app = route.params.app;
    const tag = navTagOf(route._tag);
    const section = sectionOf(route._tag)?.id;
    return h.nav
      .class('bottom-bar')
      .attr('aria-label', 'Sections')
      .children(
        item('overview', 'Overview', 'grid-view', pageHref(app, 'Overview', here), tag === 'Overview'),
        item(
          'deployments',
          'Deployments',
          'layers',
          pageHref(app, 'Deployments', here),
          tag === 'Deployments',
        ),
        item('logs', 'Logs', 'logs', pageHref(app, 'Logs', here), tag === 'Logs'),
        item(
          'observe',
          'Observability',
          'activity',
          pageHref(app, 'Traces', here),
          section === 'observability',
        ),
        more('More', 'menu', AppShellMessage.ClickedMore(), sheet),
      );
  }
  return h.nav
    .class('bottom-bar')
    .attr('aria-label', 'Sections')
    .children(
      item('apps', 'Apps', 'grid-view', appsHref(here), route._tag === 'Apps'),
      item('orgs', 'Orgs', 'group', orgsHref(here), route._tag === 'Orgs' || route._tag === 'Org'),
      admin === true
        ? item('platform', 'Platform', 'security', platformHref(here), route._tag === 'Platform')
        : admin === undefined
          ? // Platform's place, unseen, until the session says who's here: the bar's items keep their
            // widths, and the place doesn't shimmer as if it were loading something of the page's.
            h.div
              .key('platform-pending')
              .class('bottom-item invisible')
              .attr('aria-hidden', 'true')
              .children(Icon(h, 'security'), h.span.children('Platform'))
          : null,
      more('Search', 'search', AppShellMessage.PressedSearch()),
    );
};

/**
 * The session couldn't be loaded: nothing else would load either. An answer this console can't
 * read would come back the same, so that one offers Reload rather than Retry.
 */
const bootError = (
  h: Html.H<typeof AppShellMessage.Type>,
  { title, message, reload }: { readonly title: string; readonly message: string; readonly reload: boolean },
) =>
  h.div.class('grid h-dvh place-items-center bg-[var(--canvas)] p-4').children(
    h.div.class('grid max-w-sm justify-items-center gap-1 text-center').children(
      h.div
        .class('mb-5 flex items-center gap-2 font-semibold text-[var(--heading)]')
        .children(Icon(h, 'mark', 'l'), 'Platform'),
      h.h1.class('t-heading-m').children(title),
      h.p.class('t-secondary text-pretty').attr('role', 'alert').children(message),
      Button(h, { icon: 'refresh' })
        .class('mt-4')
        .on('click', reload ? AppShellMessage.ClickedReload() : AppShellMessage.ClickedRetry())
        .children(reload ? 'Reload' : 'Retry'),
    ),
  );
