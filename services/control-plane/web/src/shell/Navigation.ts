/**
 * The sidebar, on the canvas beside the page: the scope switcher (app and
 * stage), search, then inside an app its eight destinations, the ones with
 * several pages opening in place; outside, the platform's own pages. At the
 * foot, the way out to every app, and the account. Folded, it's a rail of
 * icons whose sections open as flyouts.
 *
 * A page about a part of the stage shows only when the stage's live
 * deployment declares it, and the pages a stage had when this browser last
 * saw it show at once, so they don't pop in late.
 */
import type { MeResponse } from '@ericminassian/platform-core';
import { Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { Menu } from 'effect/ui/kit';
import { ACCESS_ITEM, type AppNavTag, listedPages, type NavSection, navTagOf } from '#domain/nav';
import { appsHref, hereOf, orgsHref, pageHref, platformHref, settingsHref, stageOf } from '../links.ts';
import { ListAlertRules } from '../queries/alerts.ts';
import { GetAppSummary, ListApps } from '../queries/apps.ts';
import { GetDeployment } from '../queries/deployments.ts';
import { GetMe } from '../queries/session.ts';
import { AppRoute, type AppPageRoute, isAppPage } from '../routes.ts';
import { Icon, type IconName } from '../ui/Icon.ts';
import { CountBadge, Kbd } from '../ui/parts.ts';
import { AccountMenu } from './AccountMenu.ts';
import { ScopeSwitcher } from './ScopeSwitcher.ts';
import { liveArgs, RememberPages, Remembered, stagePages } from './stagePages.ts';

export const NavigationMessage = UiSchema.TaggedEnum({
  ClickedLink: {},
  ClickedSearch: {},
  ToggledSection: { id: Schema.String, open: Schema.Boolean },
  /** The summary or the live deployment answered: the stage's pages may be known now. */
  SettledReads: {},
});

export const NavigationEvents = UiSchema.TaggedEnum({
  /** A link was followed: a phone's sheet closes. */
  Navigated: {},
  RequestedSearch: {},
});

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

/** A section that is one page (Overview, Logs) is a link of its own; the rest open in place. */
const isSingle = (section: NavSection) =>
  section.items.length === 1 && section.items[0]?.label === section.label;

const NavigationDef = Html.component({
  name: 'Navigation',
  props: Schema.Struct({
    route: AppRoute,
    folded: Schema.Boolean,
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
    })
    .on('click', NavigationMessage.ClickedLink())
    .children(
      options.sub ? null : Icon(h, link.icon),
      h.span.class('nav-label').children(link.label),
      link.badge !== undefined && link.badge > 0 ? CountBadge(h, link.badge, 'firing') : null,
    );

export const Navigation = NavigationDef.make({
  init: ($) => ({ remembered: $.props.initialPages, opened: [], closed: [] }),
  update: {
    ClickedLink: ($) => $.emit(NavigationEvents.Navigated()),
    ClickedSearch: ($) => $.emit(NavigationEvents.RequestedSearch()),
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
    const { route, folded } = h.props;
    const here = hereOf(route);
    const me: MeResponse | undefined = AsyncResult.isSuccess(h.queries.me) ? h.queries.me.value : undefined;
    const admin = me?.role === 'admin';
    return h.nav
      .class('nav')
      .attr('aria-label', 'Navigation')
      .children(
        h.div.class('nav-head').children(
          ScopeSwitcher(h, {
            key: 'scope',
            props: { route, look: folded ? 'rail' : 'sidebar' },
            onEmit: { Navigated: () => NavigationMessage.ClickedLink() },
          }),
          h.button
            .class('nav-search')
            .attrs({
              type: 'button',
              'aria-label': 'Search',
              title: folded ? 'Search (⌘K)' : undefined,
              'aria-keyshortcuts': 'Meta+K Control+K',
            })
            .on('click', NavigationMessage.ClickedSearch())
            .children(Icon(h, 'search'), h.span.class('nav-label').children('Search'), Kbd(h, '⌘K')),
        ),
        h.div
          .class('nav-list')
          .children(
            isAppPage(route)
              ? appNav(
                  h,
                  route,
                  folded,
                  model,
                  stagePages(route, h.queries, model.remembered).shown,
                  h.queries.rules,
                )
              : platformNav(h, route, folded, admin),
          ),
        h.div
          .class('nav-foot')
          .children(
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
                  admin
                    ? navLink(
                        h,
                        {
                          key: 'platform',
                          label: 'Platform',
                          icon: 'security',
                          href: platformHref(here),
                          current: false,
                        },
                        { folded },
                      )
                    : null,
                ]
              : null,
            me === undefined
              ? h.div
                  .class('nav-account')
                  .attr('aria-hidden', 'true')
                  .children(h.span.class('skeleton size-6 rounded-full'))
              : AccountMenu(h, { key: 'account', props: { me, compact: folded } }),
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
  return listedPages(shown, current).map((section) => {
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
          links: links.map((l) => ({ key: l.key, label: l.label, href: l.href, current: l.current })),
        },
        onEmit: { Navigated: () => NavigationMessage.ClickedLink() },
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
            // Closed over the page on screen, the section marks where you are.
            'data-here': here && !open ? '' : undefined,
          })
          .on('click', NavigationMessage.ToggledSection({ id: section.id, open: !open }))
          .children(
            Icon(h, section.icon),
            h.span.class('nav-label').children(section.label),
            !open && badge > 0 ? CountBadge(h, badge, 'firing') : null,
            h.span.class('nav-caret').children(Icon(h, 'angle-right', 's')),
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
  admin: boolean,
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
    admin
      ? navLink(
          h,
          {
            key: 'platform',
            label: 'Platform',
            icon: 'security',
            href: platformHref(here),
            current: route._tag === 'Platform',
          },
          { folded },
        )
      : null,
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
                    l.current ? Icon(h, 'check', 's') : null,
                  ),
              ),
            ),
          ),
        ),
    });
  },
});
