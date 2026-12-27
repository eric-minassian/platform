/**
 * The signed-in console, a workspace: the sidebar on the canvas (⌘B folds it to
 * a rail, and a narrow window starts with it folded), the page on a panel inset
 * beside it with the top bar over it. On a phone the bar at the bottom holds
 * the main pages, and a sheet the rest. The frame and the page render while the
 * session is still being read, so they load side by side; the API answers 401
 * for anyone signed out, and the client sends them to sign in. If the session
 * fails before the platform has answered anything, nothing else would load
 * either: a screen of its own says so, with Retry. Once anything has answered,
 * the page may be showing it, so the shell stays, and the account at the
 * sidebar's foot says the session couldn't be read.
 *
 * The keys that work everywhere are here: ⌘K, ⌘B, `?`, and `G` then a letter
 * for each of the app's pages (`domain/nav.ts`).
 */
import { Effect, Option, Record, Schema, Stream } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, Component, Router, Subscription, UiSchema } from 'effect/ui';
import { Html, HtmlSubscription } from 'effect/ui/html';
import { failureMessage, failureOf } from '#domain/errors';
import { type AppNavTag, NAV_ITEMS, NAV_TAGS } from '#domain/nav';
import { ApiActivity, ApiStatus, IDLE_STATUS } from '../api/ApiActivity.ts';
import { isUnreadable } from '../api/ConsoleClient.ts';
import { HoldCharts } from '../charts/ChartFrames.ts';
import { hereOf, navHref } from '../links.ts';
import { Navigate } from '../navigate.ts';
import { PAGE_CODE } from '../pages/code.ts';
import { GetAppSummary, ListApps } from '../queries/apps.ts';
import { GetDeployment } from '../queries/deployments.ts';
import { GetMe } from '../queries/session.ts';
import { AppRoute, isAppPage } from '../routes.ts';
import { ReloadConsole } from '../ui/ErrorState.ts';
import { Icon } from '../ui/Icon.ts';
import { Button } from '../ui/parts.ts';
import { RetryButton } from '../ui/Retry.ts';
import { SHELL_CODE } from './code.ts';
import { ConsoleKey, ConsoleMessage } from './ConsoleKey.ts';
import { Navigation } from './Navigation.ts';
import { SettleNavigation } from './settle.ts';
import { isUnknownApp, liveArgs, Remembered, stagePages } from './stagePages.ts';
import { Toolbar } from './Toolbar.ts';
import { NARROW, PHONE, Viewport } from './viewport.ts';

const HelpDialog = Component.lazy('HelpDialog', () => SHELL_CODE.HelpDialog().then((m) => m.HelpDialog));
const CommandPalette = Component.lazy('CommandPalette', () =>
  SHELL_CODE.CommandPalette().then((m) => m.CommandPalette),
);
const PrefetchReads = Component.lazy('PrefetchReads', () =>
  SHELL_CODE.PrefetchReads().then((m) => m.PrefetchReads),
);

/**
 * The page changes width on every frame of a fold: ms, the transition's own (`--motion-slow`) and the frames
 * it takes to start.
 */
const holdCharts = HoldCharts.make({ ms: 250 });

export const AppShellMessage = UiSchema.TaggedEnum({
  ChangedApiStatus: { status: ApiStatus },
  ChangedNarrow: { narrow: Schema.Boolean },
  ChangedPhone: { phone: Schema.Boolean },
  /** ⌘B, or the top bar's toggle. */
  ToggledNav: {},
  PressedSearch: {},
  /** A key pressed after ⌘K, before the palette was there to take it. */
  TypedAhead: { key: Schema.String },
  RequestedClosePalette: {},
  ToggledHelp: {},
  RequestedCloseHelp: {},
  /** `G` then a page's letter. */
  PressedGoTo: { tag: Schema.Literals(NAV_TAGS) },
  ClickedReload: {},
  /** The first page is up, and the browser has nothing better to do. */
  GotIdle: {},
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
     * The window is narrower than 1024px: the navigation folds unless the viewer chose otherwise.
     * `null` until its media query answers (`layoutOf`).
     */
    narrow: Schema.NullOr(Schema.Boolean),
    phone: Schema.NullOr(Schema.Boolean),
    palette: Schema.Boolean,
    /** What was typed while the palette opened: what it starts with. */
    typed: Schema.String,
    help: Schema.Boolean,
    /** What the first page doesn't need is there: Help, the palette, reading ahead for a link pointed at. */
    rest: Schema.Boolean,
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
    // The stage's pages, which `G` and Help know (the navigation's own reads, so the same requests):
    // another app's or stage's aren't its own.
    apps: { query: ListApps, args: () => ({}) },
    summary: {
      query: GetAppSummary,
      dropPrevious: true,
      args: ({ props }) => (isAppPage(props.route) ? { app: props.route.params.app } : undefined),
    },
    live: {
      query: GetDeployment,
      dropPrevious: true,
      args: ({ props, queries }) => liveArgs(props.route, queries.summary),
    },
  },
  // A reload may be in a window of another width: its first frame takes the entry's reading.
  restore: (model) => ({
    ...model,
    narrow: null,
    phone: null,
    status: IDLE_STATUS,
    palette: false,
    typed: '',
    help: false,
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

/** The app's pages the stage on screen has, which `G` goes to and Help lists; none outside an app. */
const pagesHere = (
  route: AppRoute,
  queries: Parameters<typeof stagePages>[1] & { readonly summary: Parameters<typeof isUnknownApp>[1] },
  remembered: Remembered,
): ReadonlyArray<AppNavTag> => {
  if (!isAppPage(route) || isUnknownApp(route, queries.summary)) return [];
  const { shown } = stagePages(route, queries, remembered);
  return NAV_TAGS.filter((tag) => {
    const feature = NAV_ITEMS.find((item) => item.tag === tag)?.feature;
    return feature === undefined || shown?.includes(tag) === true;
  });
};

/** A page's code, and its styles, start on link intent (hover, focus, touch), before the click. */
const LOADS_CODE = Record.map(PAGE_CODE, ({ load }) => () => {
  // A failed load is the page's to report, once it's shown.
  load().catch(() => undefined);
  return [];
});

const idle = Effect.callback<void>((resume) => {
  const { requestIdleCallback: whenIdle, cancelIdleCallback } = globalThis;
  if (whenIdle === undefined) {
    const timer = setTimeout(() => resume(Effect.void), 200);
    return Effect.sync(() => clearTimeout(timer));
  }
  const id = whenIdle(() => resume(Effect.void));
  return Effect.sync(() => cancelIdleCallback(id));
});

/** Every page's own keys: `G`, then its letter. */
const GO_TO = NAV_ITEMS.flatMap(({ key, tag }) =>
  key === undefined
    ? []
    : [{ keys: ['g', key.toLowerCase()] as const, message: AppShellMessage.PressedGoTo({ tag }) }],
);

/**
 * The palette's code is still on its way on a first visit, and its dialog a frame behind ⌘K on any: what's
 * typed until it's open is kept for it, and doesn't reach the page (`G` then a letter goes somewhere).
 */
const typedAhead = ({
  key,
  modal,
  composing,
  ctrl,
  meta,
  alt,
}: Html.KeyPayload & { readonly modal: boolean }) => {
  if (modal || composing || ctrl || meta || alt) return undefined;
  if (key === 'Escape') return AppShellMessage.RequestedClosePalette();
  return key === 'Backspace' || key === 'Enter' || Array.from(key).length === 1
    ? AppShellMessage.TypedAhead({ key })
    : undefined;
};

export const AppShell = AppShellDef.make({
  init: () => ({
    status: IDLE_STATUS,
    narrow: null,
    phone: null,
    palette: false,
    typed: '',
    help: false,
    rest: false,
    boot: false,
  }),
  update: {
    ChangedApiStatus: ($, { status }) => $.evolve({ status }),
    ChangedNarrow: ($, { narrow }) => {
      const changed = $.evolve({ narrow });
      const folds = $.reads.prefs.nav === 'auto' && narrow !== layoutOf($.model, $.props).narrow;
      return folds ? changed.run(holdCharts) : changed;
    },
    ChangedPhone: ($, { phone }) => $.evolve({ phone }),
    ToggledNav: ($) => {
      const { narrow, phone } = layoutOf($.model, $.props);
      if (phone) return $.model;
      const prefs = $.reads.prefs;
      const folded = prefs.nav === 'auto' ? narrow : prefs.nav === 'folded';
      return $.send(
        ConsoleKey,
        ConsoleMessage.ChangedPrefs({ prefs: { ...prefs, nav: folded ? 'open' : 'folded' } }),
      ).run(holdCharts);
    },
    PressedSearch: ($) => $.evolve({ palette: (open) => !open, typed: '', help: false, rest: true }),
    TypedAhead: ($, { key }) =>
      $.evolve({
        typed: (typed) => (key === 'Backspace' ? typed.slice(0, -1) : key === 'Enter' ? typed : typed + key),
      }),
    RequestedClosePalette: ($) => $.evolve({ palette: false }),
    ToggledHelp: ($) => $.evolve({ help: (open) => !open, rest: true }),
    RequestedCloseHelp: ($) => $.evolve({ help: false }),
    PressedGoTo: ($, { tag }) => {
      const { route, pages } = $.props;
      if (!isAppPage(route) || !pagesHere(route, $.queries, pages).includes(tag)) return $.model;
      return $.run(Navigate.make({ href: navHref(route.params.app, hereOf(route), { tag }) }));
    },
    GotIdle: ($) => $.evolve({ rest: true }),
    ClickedReload: ($) => $.run(ReloadConsole.make().pipe(Command.asNoop)),
    FailedSession: ($) => ($.model.status.reached || $.model.boot ? $.model : $.evolve({ boot: true })),
    LoadedSession: ($) => ($.model.boot ? $.evolve({ boot: false }) : $.model),
  },
  subscriptions: ({ props, model }) => [
    Router.prefetch(AppRoute, LOADS_CODE),
    model.rest || model.status.busy || !model.status.reached
      ? null
      : Subscription.make('idle', Stream.fromEffect(idle).pipe(Stream.map(() => AppShellMessage.GotIdle()))),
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
    HtmlSubscription.keySequences([
      { key: 'k', mod: true, whileTyping: true, whileModal: true, message: AppShellMessage.PressedSearch() },
      { key: 'b', mod: true, message: AppShellMessage.ToggledNav() },
      { key: '?', message: AppShellMessage.ToggledHelp() },
      ...GO_TO,
    ]),
    model.palette
      ? HtmlSubscription.onDocument('keydown', typedAhead, { capture: true, preventDefault: true })
      : null,
  ],
  view: (h, model) => {
    const { route, pages } = h.props;
    const me = h.queries.me;
    const failure = failureOf(me);
    if (model.boot && AsyncResult.isFailure(me)) {
      return bootError(h, {
        // Only a request nothing answered failed to reach the platform; any answer came from it.
        title: failure?.kind === 'unreachable' ? 'Can’t reach the platform' : 'Couldn’t load the session',
        message: failure === undefined ? 'The console ran into a problem.' : failureMessage(failure),
        reload: isUnreadable(failure),
      });
    }
    const { nav } = h.reads.prefs;
    const { narrow, phone } = layoutOf(model, h.props);
    const folded = nav === 'auto' ? narrow : nav === 'folded';
    const navigation = Navigation(h, {
      key: 'nav',
      props: { route, look: phone ? 'phone' : folded ? 'rail' : 'sidebar', initialPages: pages },
      onEmit: {
        RequestedSearch: () => AppShellMessage.PressedSearch(),
        RequestedHelp: () => AppShellMessage.ToggledHelp(),
      },
    });
    return h.div
      .class('shell')
      .attr('data-layout', phone ? 'phone' : folded ? 'rail' : 'open')
      .children(
        h.a.class('skip-link btn').attr('href', '#main').children('Skip to content'),
        phone ? null : navigation,
        h.div.class('main').children(
          Toolbar(h, {
            key: 'toolbar',
            props: { route, status: model.status, phone, folded, help: model.help },
            onEmit: {
              RequestedToggleNav: () => AppShellMessage.ToggledNav(),
              RequestedSearch: () => AppShellMessage.PressedSearch(),
              RequestedHelp: () => AppShellMessage.ToggledHelp(),
            },
          }),
          h.main
            .id('main')
            .class('content')
            .attr('tabindex', '-1')
            .onMount(SettleNavigation({ path: AppRoute.printPath(route), url: AppRoute.print(route) }))
            .children(h.slots.page),
        ),
        phone ? navigation : null,
        model.rest
          ? [
              HelpDialog(h, {
                key: 'help',
                props: { open: model.help, pages: pagesHere(route, h.queries, pages) },
                onEmit: { RequestedClose: () => AppShellMessage.RequestedCloseHelp() },
              }),
              CommandPalette(h, {
                key: 'palette',
                props: { open: model.palette, typed: model.typed, route, phone },
                onEmit: {
                  RequestedClose: () => AppShellMessage.RequestedClosePalette(),
                  RequestedHelp: () => AppShellMessage.ToggledHelp(),
                },
              }),
              PrefetchReads(h, { key: 'prefetch', props: {} }),
            ]
          : null,
      );
  },
});

/**
 * The session couldn't be loaded: nothing else would load either. An answer this console can't
 * read would come back the same, so that one offers Reload rather than Retry.
 */
const bootError = (
  h: Html.H<typeof AppShellMessage.Type>,
  { title, message, reload }: { readonly title: string; readonly message: string; readonly reload: boolean },
) =>
  h.div
    .class('grid h-dvh place-items-center bg-[var(--canvas)] p-4')
    .children(
      h.div
        .class('grid max-w-sm justify-items-center gap-1 text-center')
        .children(
          h.div
            .class('mb-5 flex items-center gap-2 font-semibold text-[var(--heading)]')
            .children(Icon(h, 'mark', 'l'), 'Platform'),
          h.h1.class('t-heading-m').children(title),
          h.p.class('t-secondary text-pretty').attr('role', 'alert').children(message),
          h.div
            .class('mt-4')
            .children(
              reload
                ? Button(h, { icon: 'refresh-cw' })
                    .on('click', AppShellMessage.ClickedReload())
                    .children('Reload')
                : RetryButton(h, { key: 'retry' }),
            ),
        ),
    );
