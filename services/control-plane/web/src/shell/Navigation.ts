/**
 * The sidebar, on the canvas beside the page: the scope switcher (app and
 * stage), search, then inside an app its eight destinations, the ones with
 * several pages opening in place; outside, the platform's own pages. At the
 * foot, the way out to every app, and the account. Folded, it's a rail of
 * icons whose sections open as flyouts.
 *
 * A page about a part of the stage shows only when the stage's live
 * deployment declares it, and the pages a stage had when this browser last
 * saw it show at once. On a first visit the whole frame draws at once anyway:
 * rows of a link's size hold the place of what isn't known yet (the stage's
 * parts and the sections after them, the admin's Platform link, the account),
 * and what lands replaces them rather than moving down or up.
 *
 * On a phone it's a sheet over the page, and a modal one while it's open
 * (`SheetModal`).
 */
import type { MeResponse } from '@ericminassian/platform-core';
import { Effect, Option, Schema, Stream } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, Component, Mount, UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { Dismissal, Menu } from 'effect/ui/kit';
import { failureOf } from '#domain/errors';
import { ACCESS_ITEM, type AppNavTag, listedPages, type NavSection, navTagOf } from '#domain/nav';
import { isUnreadable } from '../api/ConsoleClient.ts';
import { appsHref, hereOf, orgsHref, pageHref, platformHref, settingsHref, stageOf } from '../links.ts';
import { ListAlertRules } from '../queries/alerts.ts';
import { GetAppSummary, ListApps } from '../queries/apps.ts';
import { GetDeployment } from '../queries/deployments.ts';
import { GetMe } from '../queries/session.ts';
import { AppRoute, type AppPageRoute, isAppPage } from '../routes.ts';
import { Icon, type IconName } from '../ui/Icon.ts';
import { CountBadge, Kbd, Skeleton } from '../ui/parts.ts';
import { withMod } from '../ui/shortcut.ts';
import { AccountMenu } from './AccountMenu.ts';
import { focusBack, tabbablesIn } from './focus.ts';
import { ScopeSwitcher } from './ScopeSwitcher.ts';
import { isUnknownApp, liveArgs, RememberPages, Remembered, stagePages } from './stagePages.ts';

export const NavigationMessage = UiSchema.TaggedEnum({
  /** `leaves`: the link leads away from the page on screen. */
  ClickedLink: { leaves: Schema.Boolean },
  ClickedSearch: {},
  RequestedCloseSheet: {},
  ToggledSection: { id: Schema.String, open: Schema.Boolean },
  /** The summary or the live deployment answered: the stage's pages may be known now. */
  SettledReads: {},
});

export const NavigationEvents = UiSchema.TaggedEnum({
  /** A link was followed: a phone's sheet closes. `leaves`: to another page. */
  Navigated: { leaves: Schema.Boolean },
  RequestedSearch: {},
  /** Escape or Android's back gesture in the phone's open sheet. */
  RequestedCloseSheet: {},
});

/**
 * A phone's sheet of navigation, open, behaves as the modal it looks like (`AppShell` makes the
 * page behind it inert): focus moves into it, onto the link of the page on screen; Tab and
 * Shift+Tab go round inside it; Escape, or Android's back gesture, closes it, once any menu open
 * in it has closed (the kit's dismissal stack). As it closes, focus goes back to More (`to`),
 * unless it closed for a link to another page, whose heading then takes focus (`settleFocus`).
 * The sheet stays in the document while closed, `inert`, so it slides as it always has.
 */
export const SheetModal = Mount.makeStream(
  'SheetModal',
  { args: { open: Schema.Boolean, returnFocus: Schema.Boolean, to: Schema.String } },
  (nav: HTMLElement, _initial, changes) => {
    // What had focus as the sheet opened: where focus goes back to when there's no More (⌘B on a
    // page of the platform's).
    const opened: { from: HTMLElement | null } = { from: null };
    const document = nav.ownerDocument;
    return changes.pipe(
      // Only an open or a close matters; the first args are a change from closed.
      Stream.mapAccum(
        () => false,
        (wasOpen, next) => [next.open, next.open === wasOpen ? [] : [next]] as const,
      ),
      Stream.switchMap(({ open, returnFocus, to }) =>
        open
          ? Stream.merge(
              Dismissal.trackDismissal(nav, { reasons: ['escape-key', 'close-watcher'] }),
              holdFocus(nav, opened),
            )
          : returnFocus
            ? Stream.fromEffectDrain(
                focusBack(
                  document,
                  () => document.getElementById(to) ?? (opened.from?.isConnected ? opened.from : null),
                  nav,
                ),
              )
            : Stream.empty,
      ),
    );
  },
);

/** Focus into the open sheet, on the page on screen's link (or its closed section), and Tab kept in it. */
const holdFocus = (nav: HTMLElement, opened: { from: HTMLElement | null }): Stream.Stream<never> =>
  Stream.callback<never>(() =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const document = nav.ownerDocument;
        const from = document.activeElement;
        opened.from =
          from instanceof HTMLElement && from !== document.body && !nav.contains(from) ? from : null;
        // A frame on, once the sheet has lost `inert` and laid out.
        const frame = requestAnimationFrame(() => {
          if (nav.contains(document.activeElement)) return;
          const items = tabbablesIn(nav);
          const target =
            items.find((el) => el.getAttribute('aria-current') === 'page') ??
            items.find((el) => el.hasAttribute('data-here')) ??
            items[0];
          target?.focus({ preventScroll: true });
        });
        // In the bubble phase, after a menu in the sheet has handled its own Tab.
        const onKeyDown = (event: KeyboardEvent) => {
          if (event.key !== 'Tab' || event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey)
            return;
          const items = tabbablesIn(nav);
          const first = items[0];
          const last = items.at(-1);
          if (first === undefined || last === undefined) return;
          const active = document.activeElement;
          const to =
            active === null || !nav.contains(active)
              ? event.shiftKey
                ? last
                : first
              : event.shiftKey
                ? active === first
                  ? last
                  : undefined
                : active === last
                  ? first
                  : undefined;
          if (to === undefined) return;
          event.preventDefault();
          to.focus();
        };
        document.addEventListener('keydown', onKeyDown);
        return () => {
          cancelAnimationFrame(frame);
          document.removeEventListener('keydown', onKeyDown);
        };
      }),
      (release) => Effect.sync(release),
    ),
  );

/**
 * Rows of the list that move because rows above them landed or left (Cost and Settings, drawn
 * before a first visit's parts are known, on a stage with fewer parts; another stage with other
 * parts) slide there from where they were, rather than jump. Only for rows the list itself gained
 * or lost: a section opening, or the rail folding, moves the rows at once, as it always has.
 */
const SlideRows = Mount.make('SlideRows', { args: {} }, (list: HTMLElement) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const view = list.ownerDocument.defaultView;
      const tops = new Map<Element, number>();
      const measure = () => {
        tops.clear();
        for (const row of list.children) if (row instanceof HTMLElement) tops.set(row, row.offsetTop);
      };
      const mutations = new MutationObserver((records) => {
        const still = view?.matchMedia('(prefers-reduced-motion: reduce)').matches === true;
        if (!still && records.some((record) => record.target === list)) {
          for (const row of list.children) {
            const was = tops.get(row);
            if (!(row instanceof HTMLElement) || was === undefined || was === row.offsetTop) continue;
            row.animate([{ transform: `translateY(${was - row.offsetTop}px)` }, { transform: 'none' }], {
              duration: 240,
              // `--ease-settle`: a slow start, so the first frame after the change still reads as where it was.
              easing: 'cubic-bezier(0.3, 0, 0.2, 1)',
            });
          }
        }
        measure();
      });
      mutations.observe(list, { childList: true, subtree: true });
      const resizes = new ResizeObserver(measure);
      resizes.observe(list);
      measure();
      return () => {
        mutations.disconnect();
        resizes.disconnect();
      };
    }),
    (stop) => Effect.sync(stop),
  ).pipe(Effect.andThen(Effect.never), Effect.scoped, Effect.as(Component.noop)),
);

/** One link of the navigation, as the sidebar draws it and a flyout lists it. */
interface NavLink {
  readonly key: string;
  readonly label: string;
  readonly icon: IconName;
  readonly href: string;
  readonly current: boolean;
  readonly badge?: number | undefined;
}

/** A section's links: its pages as the stage has them, Settings with its Access tab after General. */
const linksOf = (
  section: NavSection,
  route: AppPageRoute,
  current: AppNavTag | undefined,
  firing: number,
): readonly NavLink[] => {
  const app = route.params.app;
  const here = hereOf(route);
  const tab = route._tag === 'Settings' ? (route.search.tab ?? 'general') : undefined;
  return section.items.flatMap((item): NavLink[] => {
    const link: NavLink = {
      key: item.tag,
      label: item.label,
      icon: item.icon,
      href: pageHref(app, item.tag, here),
      current: item.tag === current && (item.tag !== 'Settings' || tab === 'general'),
      badge: item.tag === 'Alerts' ? firing : undefined,
    };
    if (item.tag !== 'Settings') return [link];
    return [
      link,
      {
        key: 'Settings:access',
        label: ACCESS_ITEM.label,
        icon: ACCESS_ITEM.icon,
        href: settingsHref(app, here, 'access'),
        current: tab === 'access',
      },
    ];
  });
};

/** A section every stage lists, whatever its parts: none of its pages is about one. */
const always = (section: NavSection) => section.items.every((item) => item.feature === undefined);

/** A section that is one page (Overview, Logs) is a link of its own; the rest open in place. */
const isSingle = (section: NavSection) =>
  section.items.length === 1 && section.items[0]?.label === section.label;

const NavigationDef = Html.component({
  name: 'Navigation',
  props: Schema.Struct({
    route: AppRoute,
    folded: Schema.Boolean,
    /**
     * On a phone, the sheet: `open`, or waiting off-screen, out of reach of Tab and assistive tech
     * (and a link followed from it doesn't keep focus as it goes). `returnFocus` and `to`: whether
     * focus goes back to the element with id `to` as it closes. `null` beside the page.
     */
    sheet: Schema.NullOr(
      Schema.Struct({ open: Schema.Boolean, returnFocus: Schema.Boolean, to: Schema.String }),
    ),
    /** The pages this browser remembered when the console loaded: a seed. */
    initialPages: Remembered,
  }),
  model: Schema.Struct({
    /** What this browser remembers of each app/stage's pages, kept in step with what it saves. */
    remembered: Remembered,
    /** Sections the viewer opened or closed; the rest are open when the page on screen is in them. */
    opened: Schema.Array(Schema.String),
    closed: Schema.Array(Schema.String),
  }),
  message: NavigationMessage,
  events: NavigationEvents,
  queries: {
    me: { query: GetMe, args: () => ({}) },
    apps: { query: ListApps, args: () => ({}) },
    summary: {
      query: GetAppSummary,
      args: ({ props }) => (isAppPage(props.route) ? { app: props.route.params.app } : undefined),
      onChange: () => NavigationMessage.SettledReads(),
    },
    live: {
      query: GetDeployment,
      args: ({ props, queries }) => liveArgs(props.route, queries.summary),
      onChange: () => NavigationMessage.SettledReads(),
    },
    rules: {
      query: ListAlertRules,
      args: ({ props }) =>
        isAppPage(props.route) ? { app: props.route.params.app, stage: stageOf(props.route) } : undefined,
    },
  },
});

const navLink = (
  h: Html.H<typeof NavigationMessage.Type>,
  link: NavLink,
  options: { readonly folded: boolean; readonly sub?: boolean },
) =>
  h.a
    .key(link.key)
    .class('nav-item')
    .attrs({
      href: link.href,
      'aria-current': link.current ? 'page' : undefined,
      'data-sub': options.sub ? '' : undefined,
      // Folded, the name is the link's tooltip.
      title: options.folded ? link.label : undefined,
      // The badge's figure is drawn, not read: the name says it in words.
      'aria-label':
        link.badge !== undefined && link.badge > 0 ? `${link.label}, ${link.badge} firing` : undefined,
    })
    .on('click', NavigationMessage.ClickedLink({ leaves: !link.current }))
    .children(
      options.sub ? null : Icon(h, link.icon),
      h.span.class('nav-label').children(link.label),
      link.badge !== undefined && link.badge > 0 ? CountBadge(h, link.badge, 'firing') : null,
    );

/** A placeholder label about as wide as the label it stands for. */
const placeholderWidth = (label: string) =>
  label.length <= 4 ? 'w-10' : label.length <= 8 ? 'w-16' : 'w-20';

/** Where a row that isn't known yet will be: an icon's and a label's shimmer, a link's height. */
const navPlaceholder = (h: Html.H<typeof NavigationMessage.Type>, key: string, width: string) =>
  h.div
    .key(key)
    .class('nav-item nav-placeholder')
    .attr('aria-hidden', 'true')
    .children(
      Skeleton(h, 'size-4 flex-none rounded-[4px]'),
      Skeleton(h, `nav-placeholder-label h-3 ${width}`),
    );

/**
 * The Platform link for an admin; a placeholder of its size until the session says who's here, and
 * nothing when it couldn't say (`noSession`).
 */
const platformLink = (
  h: Html.H<typeof NavigationMessage.Type>,
  me: MeResponse | undefined,
  link: NavLink,
  folded: boolean,
  noSession: boolean,
) => {
  if (me !== undefined) return me.role === 'admin' ? navLink(h, link, { folded }) : null;
  return noSession ? null : navPlaceholder(h, link.key, 'w-16');
};

export const Navigation = NavigationDef.make({
  init: ($) => ({ remembered: $.props.initialPages, opened: [], closed: [] }),
  update: {
    ClickedLink: ($, { leaves }) => $.emit(NavigationEvents.Navigated({ leaves })),
    ClickedSearch: ($) => $.emit(NavigationEvents.RequestedSearch()),
    RequestedCloseSheet: ($) => $.emit(NavigationEvents.RequestedCloseSheet()),
    ToggledSection: ($, { id, open }) =>
      $.evolve({
        opened: (all) => (open ? [...all.filter((x) => x !== id), id] : all.filter((x) => x !== id)),
        closed: (all) => (open ? all.filter((x) => x !== id) : [...all.filter((x) => x !== id), id]),
      }),
    // Once the stage's pages are known, this browser remembers them for the next visit.
    SettledReads: ($) => {
      const { key, known } = stagePages($.props.route, $.queries, $.model.remembered);
      const saved = $.model.remembered[key];
      if (known === undefined || key === '' || (saved !== undefined && saved.join() === known.join()))
        return $.model;
      return $.evolve({ remembered: (all) => ({ ...all, [key]: known }) }).run(
        RememberPages.make({ key, pages: known }).pipe(Command.asNoop),
      );
    },
  },
  view: (h, model) => {
    const { route, folded, sheet } = h.props;
    const here = hereOf(route);
    // A read again that failed still knows who's here.
    const me: MeResponse | undefined = Option.getOrUndefined(AsyncResult.value(h.queries.me));
    // The session couldn't be read (the shell stayed, as the platform answered other reads).
    const noSession = me === undefined && AsyncResult.isFailure(h.queries.me);
    // An app that doesn't exist has nothing of its own to list: the foot's ways out are its navigation.
    const inApp = isAppPage(route) && !isUnknownApp(route, h.queries.summary);
    return h.nav
      .class('nav')
      .attrs({ 'aria-label': 'Navigation', inert: sheet !== null && !sheet.open ? '' : undefined })
      .onMount(
        // Beside the page, a sheet that never opens.
        SheetModal(sheet ?? { open: false, returnFocus: false, to: '' }).pipe(
          Mount.map(() => NavigationMessage.RequestedCloseSheet()),
        ),
      )
      .children(
        h.div.class('nav-head').children(
          ScopeSwitcher(h, {
            key: 'scope',
            props: { route, look: folded ? 'rail' : 'sidebar' },
            onEmit: { Navigated: () => NavigationMessage.ClickedLink({ leaves: true }) },
          }),
          h.button
            .class('nav-search')
            .attrs({
              type: 'button',
              'aria-label': 'Search',
              title: folded ? `Search (${withMod('K')})` : undefined,
              'aria-keyshortcuts': 'Meta+K Control+K',
            })
            .on('click', NavigationMessage.ClickedSearch())
            .children(Icon(h, 'search'), h.span.class('nav-label').children('Search'), Kbd(h, withMod('K'))),
        ),
        h.div
          .class('nav-list')
          .onMount(SlideRows({}))
          .children(
            !isAppPage(route)
              ? platformNav(h, route, folded, me, noSession)
              : inApp
                ? appNav(
                    h,
                    route,
                    folded,
                    model,
                    stagePages(route, h.queries, model.remembered).shown,
                    h.queries.rules,
                  )
                : null,
          ),
        h.div.class('nav-foot').children(
          // Drawn for an app from the first paint, and kept when it turns out not to exist, so the foot
          // doesn't move as the summary answers.
          isAppPage(route)
            ? [
                navLink(
                  h,
                  {
                    key: 'apps',
                    label: 'All apps',
                    icon: 'grid-view',
                    href: appsHref(here),
                    current: false,
                  },
                  { folded },
                ),
                navLink(
                  h,
                  { key: 'orgs', label: 'Orgs', icon: 'group', href: orgsHref(here), current: false },
                  { folded },
                ),
                platformLink(
                  h,
                  me,
                  {
                    key: 'platform',
                    label: 'Platform',
                    icon: 'security',
                    href: platformHref(here),
                    current: false,
                  },
                  folded,
                  noSession,
                ),
              ]
            : null,
          me === undefined && !noSession
            ? h.div
                .class('nav-account')
                .attr('aria-hidden', 'true')
                .children(
                  h.span.class('skeleton size-6 flex-none rounded-full'),
                  h.span
                    .class('nav-account-who gap-1')
                    .children(Skeleton(h, 'h-3 w-20'), Skeleton(h, 'h-2.5 w-12')),
                )
            : AccountMenu(h, {
                key: 'account',
                props: { me: me ?? null, compact: folded, reload: isUnreadable(failureOf(h.queries.me)) },
              }),
        ),
      );
  },
});

const appNav = (
  h: Html.H<typeof NavigationMessage.Type>,
  route: AppPageRoute,
  folded: boolean,
  model: { readonly opened: ReadonlyArray<string>; readonly closed: ReadonlyArray<string> },
  shown: ReadonlyArray<AppNavTag> | undefined,
  rules: AsyncResult.AsyncResult<ReadonlyArray<{ readonly stage: string; readonly state: string }>, unknown>,
) => {
  const stage = stageOf(route);
  const current = navTagOf(route._tag);
  const firing = AsyncResult.isSuccess(rules)
    ? rules.value.filter((r) => r.stage === stage && r.state === 'alarm').length
    : 0;
  const sections = listedPages(shown, current);
  const firstPending = sections.findIndex((section) => section.pending === true);
  const onScreen = sections.find((section) => section.items.some((item) => item.tag === current));
  // The page on screen is in a section every stage lists after the parts' (Cost, Settings).
  const hereAlways =
    onScreen !== undefined &&
    firstPending !== -1 &&
    sections.indexOf(onScreen) > firstPending &&
    always(onScreen);
  return sections.map((section, i) => {
    // Until the stage's parts are known, the sections from the first of them on are held as rows of
    // a link's size: how many parts there are decides where Cost and Settings go, so a row drawn now
    // would move when they land. Keyed apart from the sections, so those land as new rows, not as
    // these moved. On Cost or Settings, though, those two draw after a row for each part's section,
    // as for a stage with them all, so the page on screen is lit from the first paint; a stage with
    // fewer moves them up a row for each it lacks as they land, once, on a first visit only.
    if (
      firstPending !== -1 &&
      i >= firstPending &&
      !(hereAlways && section.pending !== true && always(section))
    )
      return navPlaceholder(h, `pending:${section.id}`, placeholderWidth(section.label));
    const links = linksOf(section, route, current, firing);
    const here = links.some((l) => l.current) || section.items.some((item) => item.tag === current);
    const badge = links.reduce((n, l) => n + (l.badge ?? 0), 0);
    if (isSingle(section)) {
      const [link] = links;
      return link === undefined ? null : navLink(h, { ...link, key: section.id }, { folded });
    }
    if (folded) {
      return NavFlyout(h, {
        key: section.id,
        props: {
          label: section.label,
          icon: section.icon,
          current: here,
          badge,
          links: links.map((l) => ({
            key: l.key,
            label: l.label,
            href: l.href,
            current: l.current,
            badge: l.badge ?? 0,
          })),
        },
        onEmit: { Navigated: () => NavigationMessage.ClickedLink({ leaves: true }) },
      });
    }
    const open = !model.closed.includes(section.id) && (here || model.opened.includes(section.id));
    const id = `nav-section-${section.id}`;
    return h.div
      .key(section.id)
      .class('nav-section')
      .children(
        h.button
          .class('nav-item')
          .attrs({
            type: 'button',
            'aria-expanded': open ? 'true' : 'false',
            'aria-controls': id,
            'aria-label': !open && badge > 0 ? `${section.label}, ${badge} firing` : undefined,
            // Closed over the page on screen, the section marks where you are.
            'data-here': here && !open ? '' : undefined,
          })
          .on('click', NavigationMessage.ToggledSection({ id: section.id, open: !open }))
          .children(
            Icon(h, section.icon),
            h.span.class('nav-label').children(section.label),
            // Keyed: a count that lands is a new element, not the caret's span taken over and grown.
            !open && badge > 0 ? CountBadge(h, badge, 'firing').key('badge') : null,
            h.span
              .key('caret')
              .class('nav-caret')
              .children(Icon(h, 'angle-right', 's')),
          ),
        open
          ? h.div
              .id(id)
              .class('nav-sub')
              .attrs({ role: 'group', 'aria-label': section.label })
              .children(links.map((link) => navLink(h, link, { folded, sub: true })))
          : null,
      );
  });
};

const platformNav = (
  h: Html.H<typeof NavigationMessage.Type>,
  route: AppRoute,
  folded: boolean,
  me: MeResponse | undefined,
  noSession: boolean,
) => {
  const here = hereOf(route);
  return [
    navLink(
      h,
      { key: 'apps', label: 'Apps', icon: 'grid-view', href: appsHref(here), current: route._tag === 'Apps' },
      { folded },
    ),
    navLink(
      h,
      {
        key: 'orgs',
        label: 'Orgs',
        icon: 'group',
        href: orgsHref(here),
        current: route._tag === 'Orgs' || route._tag === 'Org',
      },
      { folded },
    ),
    platformLink(
      h,
      me,
      {
        key: 'platform',
        label: 'Platform',
        icon: 'security',
        href: platformHref(here),
        current: route._tag === 'Platform',
      },
      folded,
      noSession,
    ),
  ];
};

const NavFlyoutMessage = UiSchema.TaggedEnum({
  RequestedOpen: {},
  RequestedClose: {},
  Picked: {},
});

const NavFlyoutEvents = UiSchema.TaggedEnum({ Navigated: {} });

/** A section of the folded rail: its icon opens its pages beside it. */
const NavFlyout = Html.component({
  name: 'NavFlyout',
  props: Schema.Struct({
    label: Schema.String,
    icon: Schema.String,
    current: Schema.Boolean,
    badge: Schema.Finite,
    links: Schema.Array(
      Schema.Struct({
        key: Schema.String,
        label: Schema.String,
        href: Schema.String,
        current: Schema.Boolean,
        /** Alerts firing, drawn as in the open sidebar so the flyout says which page the rail's pip is for. */
        badge: Schema.Finite,
      }),
    ),
  }),
  model: Schema.Struct({ open: Schema.Boolean }),
  message: NavFlyoutMessage,
  events: NavFlyoutEvents,
  restore: false,
}).make({
  init: () => ({ open: false }),
  update: {
    RequestedOpen: ($) => $.evolve({ open: true }),
    RequestedClose: ($) => $.evolve({ open: false }),
    Picked: ($) => $.evolve({ open: false }).emit(NavFlyoutEvents.Navigated()),
  },
  view: (h, model) => {
    const { label, links, badge } = h.props;
    return Menu(h, {
      props: {
        open: model.open,
        items: links.map((l) => ({ value: l.key, label: l.label })),
        side: 'right',
        align: 'start',
        sideOffset: 8,
      },
      onEmit: {
        RequestedOpen: () => NavFlyoutMessage.RequestedOpen(),
        RequestedClose: () => NavFlyoutMessage.RequestedClose(),
        Picked: () => NavFlyoutMessage.Picked(),
        Highlighted: () => undefined,
        RequestedQuery: () => undefined,
        Settled: () => undefined,
      },
      view: (menu) =>
        h.div.class('contents').children(
          menu
            .trigger({
              element: h.button.class('nav-item').attrs({
                type: 'button',
                'aria-label': badge > 0 ? `${label}, ${badge} firing` : label,
                title: label,
                'data-here': h.props.current ? '' : undefined,
              }),
            })
            .children(
              Icon(h, h.props.icon as IconName),
              badge > 0 ? h.span.class('nav-pip').attr('aria-hidden', 'true') : null,
            ),
          menu.positioner(h.div.class('menu-positioner')).children(
            menu.popup(h.div.class('pop min-w-44')).children(
              h.div.class('menu-label').children(label),
              links.map((l) =>
                menu
                  .linkItem({
                    element: h.a
                      .key(l.key)
                      .class('menu-item')
                      .attrs({ href: l.href, 'aria-current': l.current ? 'page' : undefined }),
                    value: l.key,
                  })
                  .children(
                    h.span.class('flex-1').children(l.label),
                    l.badge > 0 ? CountBadge(h, l.badge, 'firing') : null,
                    l.current ? Icon(h, 'check', 's') : null,
                  ),
              ),
            ),
          ),
        ),
    });
  },
});
