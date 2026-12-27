/**
 * The way round the console. Beside the page it's the sidebar: the scope
 * switcher (app and stage), search, the app's pages (the ones that stand
 * alone, then three sections that open in place, Settings at the bottom), and
 * at the foot every app, the orgs, the platform and the account. Folded it's a
 * rail of icons whose sections open beside it, on hover or a press. On a phone
 * it's a bar at the bottom with the busiest pages, and More opens the rest in a
 * sheet.
 *
 * A page about a part of the stage shows only when the stage's live
 * deployment declares it, and the pages a stage had when this browser last
 * saw it show at once. On a first visit the whole frame draws at once anyway:
 * rows of a link's size hold the place of what isn't known yet (a section that
 * waits on the stage's parts, the admin's Platform link, the account), and
 * what lands replaces them rather than moving down or up. What's under an open
 * section that may still grow isn't drawn until it's known where that ends.
 */
import type { AppSummary, MeResponse } from '@ericminassian/platform-core';
import { AppName } from '@ericminassian/platform-core/platform-api';
import { Effect, Option, Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, Component, Mount, UiSchema, type View } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { Menu } from 'effect/ui/kit';
import { failureOf } from '#domain/errors';
import { counted } from '#domain/format';
import { type Attention, attentionOn } from '#domain/issues';
import {
  type AppNavTag,
  type ListedSection,
  listedPages,
  type NavItem,
  navItemOf,
  navTagOf,
} from '#domain/nav';
import { neverDeployed } from '#domain/status';
import { isUnreadable } from '../api/ConsoleClient.ts';
import { appsHref, hereOf, navHref, orgsHref, platformHref, stageOf } from '../links.ts';
import { GetAppSummary, ListApps } from '../queries/apps.ts';
import { GetDeployment } from '../queries/deployments.ts';
import { stageMemory } from '../queries/remembered.ts';
import { GetMe } from '../queries/session.ts';
import { type AppPageRoute, AppRoute, isAppPage } from '../routes.ts';
import { Icon, type IconName } from '../ui/Icon.ts';
import { Kbd, Skeleton } from '../ui/parts.ts';
import { PhoneSheet } from '../ui/PhoneSheet.ts';
import { withMod } from '../ui/shortcut.ts';
import { AccountMenu } from './AccountMenu.ts';
import { documentsIn, flagsIn, placeOf, type Places } from './queued.ts';
import { ScopeSwitcher } from './ScopeSwitcher.ts';
import { isUnknownApp, liveArgs, RememberPages, Remembered, stagePages } from './stagePages.ts';
import { WorkKey } from './WorkKey.ts';

export const NavigationMessage = UiSchema.TaggedEnum({
  ClickedLink: {},
  ClickedSearch: {},
  ClickedHelp: {},
  RequestedSheet: { open: Schema.Boolean },
  ToggledSection: { id: Schema.String, open: Schema.Boolean },
  /** The summary or the live deployment answered: the stage's pages may be known now. */
  SettledReads: {},
});

export const NavigationEvents = UiSchema.TaggedEnum({
  RequestedSearch: {},
  RequestedHelp: {},
});

/**
 * Rows of the list that move because rows above them landed or left (Observe and Product, on a
 * stage with fewer parts than this browser remembers, or another stage with other parts) slide
 * there from where they were, rather than jump. Only for rows the list itself gained or lost: a
 * section opening moves the rows at once.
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

/** One link of the navigation. */
interface NavLink {
  readonly key: string;
  readonly label: string;
  readonly icon: IconName;
  readonly href: string;
  readonly current: boolean;
  readonly attention?: Attention | undefined;
  /** What isn't right or isn't done on that page, in words: an amber dot beside its label. */
  readonly warn?: string | undefined;
  /** An app that has never deployed has nothing to show there yet. */
  readonly off?: boolean | undefined;
}

type H = Html.H<typeof NavigationMessage.Type>;

/** An app that has never deployed has its first deploy to show, and its settings. */
const AFTER_DEPLOY = 'After the first deploy';

const attentionSaid = ({ open, firing }: Attention) =>
  `${counted(open, 'issue')} open${firing ? ', an alert is firing' : ''}`;

/** What Issues counts among the open ones, where it's put right. */
const SECRET_UNSET = 'A secret is missing on a stage';

const navDot = (h: H, warn: string) =>
  h.span.key('warn').class('nav-dot').attrs({ 'aria-hidden': 'true', title: warn });

/** A link's look: its row in the sidebar, under a section, or the rail's icon. */
type Look = 'row' | 'sub' | 'rail';

const navLink = (h: H, link: NavLink, look: Look) => {
  const rail = look === 'rail';
  const className = look === 'sub' ? 'nav-item nav-subitem' : 'nav-item';
  const label = h.span.class('nav-label').children(link.label);
  const icon = look === 'sub' ? null : Icon(h, link.icon);
  if (link.off === true)
    return h.span
      .key(link.key)
      .class(className)
      .attrs({
        role: 'link',
        'aria-disabled': 'true',
        tabindex: '0',
        title: rail ? `${link.label} · ${AFTER_DEPLOY.toLowerCase()}` : AFTER_DEPLOY,
        'aria-label': `${link.label}, ${AFTER_DEPLOY.toLowerCase()}`,
      })
      .children(icon, rail ? null : label);
  const attention = link.attention === undefined || link.attention.open === 0 ? undefined : link.attention;
  return h.a
    .key(link.key)
    .class(className)
    .attrs({
      href: link.href,
      'aria-current': link.current ? 'page' : undefined,
      // In the rail the name is the link's tooltip.
      title: rail ? link.label : undefined,
      // The count is drawn, not read: the name says it in words.
      'aria-label':
        attention === undefined
          ? link.warn !== undefined
            ? `${link.label}, ${link.warn.toLowerCase()}`
            : rail
              ? link.label
              : undefined
          : `${link.label}, ${attentionSaid(attention)}`,
    })
    .on('click', NavigationMessage.ClickedLink())
    .children(
      icon,
      rail ? null : label,
      attention === undefined
        ? null
        : rail
          ? h.span
              .class('nav-pip')
              .attrs({ 'aria-hidden': 'true', 'data-firing': attention.firing ? '' : undefined })
          : navCount(h, attention),
      link.warn === undefined || rail ? null : navDot(h, link.warn),
    );
};

const navCount = (h: H, { open, firing }: Attention) =>
  h.span
    .key('count')
    .class('nav-count')
    .attr('aria-hidden', 'true')
    .children(firing ? h.span.class('dot').attr('data-tone', 'bad') : null, String(open));

/** Where a row that isn't known yet will be: an icon's and a label's shimmer, a link's height. */
const navPlaceholder = (h: H, key: string, width: string, rail: boolean) =>
  h.div
    .key(key)
    .class('nav-item nav-placeholder')
    .attr('aria-hidden', 'true')
    .children(
      Skeleton(h, 'size-4 flex-none rounded-[4px]'),
      rail ? null : Skeleton(h, `nav-placeholder-label h-3 ${width}`),
    );

const NavigationDef = Html.component({
  name: 'Navigation',
  props: Schema.Struct({
    route: AppRoute,
    /** The sidebar with its labels, its rail of icons, or a phone's bar and sheet. */
    look: Schema.Literals(['sidebar', 'rail', 'phone']),
    /** The pages this browser remembered when the console loaded: a seed. */
    initialPages: Remembered,
  }),
  model: Schema.Struct({
    /** What this browser remembers of each app/stage's pages, kept in step with what it saves. */
    remembered: Remembered,
    /** Sections the viewer opened or closed; the rest are open when the page on screen is in them. */
    opened: Schema.Array(Schema.String),
    closed: Schema.Array(Schema.String),
    /** A phone's sheet of pages is open. */
    sheet: Schema.Boolean,
    /** It closed for a link, so focus goes to the page's heading rather than back to More. */
    followed: Schema.Boolean,
  }),
  message: NavigationMessage,
  events: NavigationEvents,
  reads: { work: { owner: WorkKey, optional: true } },
  queries: {
    me: { query: GetMe, args: () => ({}) },
    apps: { query: ListApps, args: () => ({}) },
    // The pages of the app or stage before aren't listed as this one's: until its own are read, they're
    // what the list of apps or this browser knows of it.
    summary: {
      query: GetAppSummary,
      dropPrevious: true,
      args: ({ props }) => (isAppPage(props.route) ? { app: props.route.params.app } : undefined),
      onChange: () => NavigationMessage.SettledReads(),
    },
    live: {
      query: GetDeployment,
      dropPrevious: true,
      args: ({ props, queries }) => liveArgs(props.route, queries.summary),
      onChange: () => NavigationMessage.SettledReads(),
    },
  },
  restore: (model) => ({ ...model, sheet: false, followed: false }),
});

/** Whether nothing of each app was ever deployed, on any stage, as this browser last saw. */
const undeployedMemory = stageMemory('undeployed', Schema.Boolean);
const isUndeployed = (app: AppName, summary: AppSummary | undefined): boolean =>
  summary === undefined ? undeployedMemory.read(app) === true : neverDeployed(summary);

const RememberUndeployed = Command.make(
  'RememberUndeployed',
  { args: { app: AppName, undeployed: Schema.Boolean } },
  ({ app, undeployed }) => undeployedMemory.write(app, undeployed),
);

/** What the app's rows are drawn from. */
interface AppNav {
  readonly route: AppPageRoute;
  readonly sections: ReadonlyArray<ListedSection>;
  /** Which parts the stage has is known, or remembered: the sections are all there are. */
  readonly known: boolean;
  readonly current: NavItem | undefined;
  readonly attention: Attention | undefined;
  /** A stage has no value for a secret it declares: Issues says which, Settings › Secrets sets it. */
  readonly secretUnset: boolean;
  /** What someone changed on the stage and hasn't saved, by the page it waits on. */
  readonly queued: Places | undefined;
  readonly undeployed: boolean;
}

/** What waits on a page to be saved, in words; none on most. */
const queuedOn = ({ route, queued }: AppNav, tag: AppNavTag): string | undefined => {
  const place = placeOf(route.params.app, stageOf(route));
  const changes =
    tag === 'Database'
      ? Object.values(documentsIn(queued, place)).reduce((n, { length }) => n + length, 0)
      : tag === 'Flags'
        ? Object.keys(flagsIn(queued, place)).length
        : 0;
  return changes === 0 ? undefined : `${counted(changes, 'change')} queued`;
};

const linkOf = (nav: AppNav, item: NavItem): NavLink => {
  const { route, current, undeployed } = nav;
  return {
    key: item.tab === undefined ? item.tag : `${item.tag}:${item.tab}`,
    label: item.label,
    icon: item.icon,
    href: navHref(route.params.app, hereOf(route), item),
    current: item === current,
    attention: item.tag === 'Issues' ? nav.attention : undefined,
    warn: nav.secretUnset && item.tab === 'secrets' ? SECRET_UNSET : queuedOn(nav, item.tag),
    off: undeployed && item !== current && item.tag !== 'Deployments' && item.tag !== 'Settings',
  };
};

/** The app's pages: links, and sections that open in place (or beside the rail). */
const appRows = (
  h: H,
  nav: AppNav,
  model: { readonly opened: ReadonlyArray<string>; readonly closed: ReadonlyArray<string> },
  rail: boolean,
): ReadonlyArray<View.Content<typeof NavigationMessage.Type>> => {
  // The page on screen is in a section that may have more once the stage's parts are known.
  const filling =
    nav.known || rail
      ? undefined
      : nav.sections.find(({ items }) => items.some((i) => i.feature && i === nav.current));
  const after = filling === undefined ? nav.sections.length : nav.sections.indexOf(filling);
  return nav.sections.flatMap((section, at): ReadonlyArray<View.Content<typeof NavigationMessage.Type>> => {
    // Those under it wait, and are drawn where they'll stay.
    if (at > after && section.foot !== true) return [];
    // Settings stands at the list's foot, apart from the pages.
    const gap = section.foot === true ? [h.div.key('gap').class('nav-gap')] : [];
    if (section.pending === true) return [...gap, navPlaceholder(h, `pending:${section.id}`, 'w-20', rail)];
    const links = section.items.map((item) => linkOf(nav, item));
    const [only] = links;
    if (section.alone === true)
      return only === undefined
        ? gap
        : [...gap, navLink(h, { ...only, key: section.id }, rail ? 'rail' : 'row')];
    if (links.every((link) => link.off === true)) {
      return [
        ...gap,
        h.span
          .key(section.id)
          .class('nav-item nav-sec')
          .attrs({
            role: 'button',
            'aria-disabled': 'true',
            tabindex: '0',
            title: rail ? `${section.label} · ${AFTER_DEPLOY.toLowerCase()}` : AFTER_DEPLOY,
            'aria-label': `${section.label}, ${AFTER_DEPLOY.toLowerCase()}`,
          })
          .children(
            Icon(h, section.icon),
            rail ? null : h.span.class('nav-label').children(section.label),
            rail ? null : Icon(h, 'chevron-right', 's'),
          ),
      ];
    }
    const here = links.some((link) => link.current);
    const warn = links.find((link) => link.warn !== undefined)?.warn;
    if (rail) {
      return [
        ...gap,
        NavFlyout(h, {
          key: section.id,
          props: {
            label: section.label,
            icon: section.icon,
            current: here,
            links: links.map((link) => ({
              key: link.key,
              label: link.label,
              href: link.href,
              current: link.current,
              warn: link.warn,
            })),
          },
          onEmit: { Navigated: () => NavigationMessage.ClickedLink() },
        }),
      ];
    }
    const open = !model.closed.includes(section.id) && (here || model.opened.includes(section.id));
    const id = `nav-section-${section.id}`;
    return [
      ...gap,
      h.div
        .key(section.id)
        .class('nav-section')
        .children(
          h.button
            .class('nav-item nav-sec')
            .attrs({
              type: 'button',
              'aria-expanded': open ? 'true' : 'false',
              'aria-controls': id,
              'aria-label':
                warn === undefined || open ? undefined : `${section.label}, ${warn.toLowerCase()}`,
              // Closed over the page on screen, the section marks where you are.
              'data-here': here && !open ? '' : undefined,
            })
            .on('click', NavigationMessage.ToggledSection({ id: section.id, open: !open }))
            .children(
              Icon(h, section.icon),
              h.span.class('nav-label').children(section.label),
              // Open, its own page carries the mark.
              warn === undefined || open ? null : navDot(h, warn),
              Icon(h, 'chevron-right', 's'),
            ),
          open
            ? h.div
                .id(id)
                .class('nav-sub')
                .attrs({ role: 'group', 'aria-label': section.label })
                .children(links.map((link) => navLink(h, link, 'sub')))
            : null,
        ),
    ];
  });
};

/** The platform's own pages, the page on screen among them; `admin`: `undefined` until the session says. */
const platformLinks = (
  route: AppRoute,
  admin: boolean | undefined,
  apps: string,
): ReadonlyArray<NavLink | 'pending'> => {
  const here = hereOf(route);
  return [
    { key: 'apps', label: apps, icon: 'layout-grid', href: appsHref(here), current: route._tag === 'Apps' },
    {
      key: 'orgs',
      label: 'Orgs',
      icon: 'users',
      href: orgsHref(here),
      current: route._tag === 'Orgs' || route._tag === 'Org',
    },
    ...(admin === undefined
      ? (['pending'] as const)
      : admin
        ? [
            {
              key: 'platform',
              label: 'Platform',
              icon: 'shield' as const,
              href: platformHref(here),
              current: route._tag === 'Platform',
            },
          ]
        : []),
  ];
};

const platformRows = (h: H, links: ReadonlyArray<NavLink | 'pending'>, look: Look) =>
  links.map((link) =>
    link === 'pending'
      ? navPlaceholder(h, 'pending:platform', 'w-16', look === 'rail')
      : navLink(h, link, look),
  );

export const Navigation = NavigationDef.make({
  init: ($) => ({
    remembered: $.props.initialPages,
    opened: [],
    closed: [],
    sheet: false,
    followed: false,
  }),
  update: {
    ClickedLink: ($) => ($.model.sheet ? $.evolve({ sheet: false, followed: true }) : $.model),
    ClickedSearch: ($) => $.emit(NavigationEvents.RequestedSearch()),
    ClickedHelp: ($) => $.emit(NavigationEvents.RequestedHelp()),
    RequestedSheet: ($, { open }) => $.evolve({ sheet: open, followed: false }),
    ToggledSection: ($, { id, open }) =>
      $.evolve({
        opened: (all) => (open ? [...all.filter((x) => x !== id), id] : all.filter((x) => x !== id)),
        closed: (all) => (open ? all.filter((x) => x !== id) : [...all.filter((x) => x !== id), id]),
      }),
    // Once the stage's pages are known, this browser remembers them for the next visit.
    SettledReads: ($) => {
      const { route } = $.props;
      const { summary } = $.queries;
      const { key, known } = stagePages(route, $.queries, $.model.remembered);
      const saved = $.model.remembered[key];
      const settled =
        isAppPage(route) && AsyncResult.isSuccess(summary)
          ? $.run(
              RememberUndeployed.make({
                app: route.params.app,
                undeployed: isUndeployed(route.params.app, summary.value),
              }).pipe(Command.asNoop),
            )
          : $.evolve({});
      if (known === undefined || key === '' || (saved !== undefined && saved.join() === known.join()))
        return settled;
      return settled
        .evolve({ remembered: (all) => ({ ...all, [key]: known }) })
        .run(RememberPages.make({ key, pages: known }).pipe(Command.asNoop));
    },
  },
  view: (h, model) => {
    const { route, look } = h.props;
    // A read again that failed still knows who's here.
    const me: MeResponse | undefined = Option.getOrUndefined(AsyncResult.value(h.queries.me));
    // The session couldn't be read (the shell stayed, as the platform answered other reads).
    const noSession = me === undefined && AsyncResult.isFailure(h.queries.me);
    const admin = me === undefined ? (noSession ? false : undefined) : me.role === 'admin';
    const summary = AsyncResult.isSuccess(h.queries.summary) ? h.queries.summary.value : undefined;
    // An app that doesn't exist has nothing of its own to list: its navigation is the platform's.
    const { shown } = stagePages(route, h.queries, model.remembered);
    const nav: AppNav | undefined =
      isAppPage(route) && !isUnknownApp(route, h.queries.summary)
        ? {
            route,
            sections: listedPages(shown, navTagOf(route._tag)),
            known: shown !== undefined,
            current: navItemOf(route._tag, route._tag === 'Settings' ? route.search.tab : undefined),
            attention: summary && attentionOn(summary, stageOf(route)),
            secretUnset: (summary?.issues?.secrets ?? 0) > 0,
            queued: h.reads.work?.places,
            undeployed: isUndeployed(route.params.app, summary),
          }
        : undefined;
    const account = (where: 'sidebar' | 'rail' | 'bar') =>
      me === undefined && !noSession
        ? h.div
            .key('account-pending')
            .class(where === 'bar' ? 'bottom-item invisible' : 'nav-account')
            .attr('aria-hidden', 'true')
            .children(
              where === 'bar'
                ? [Icon(h, 'user'), h.span.children('Account')]
                : [
                    h.span.class('skeleton size-7 flex-none rounded-full'),
                    where === 'rail'
                      ? null
                      : h.span
                          .class('nav-account-who gap-1.5')
                          .children(Skeleton(h, 'h-3 w-20'), Skeleton(h, 'h-2.5 w-12')),
                  ],
            )
        : AccountMenu(h, {
            key: 'account',
            props: { me: me ?? null, look: where, reload: isUnreadable(failureOf(h.queries.me)) },
            onEmit: { RequestedHelp: () => NavigationMessage.ClickedHelp() },
          });

    if (look === 'phone') {
      if (nav === undefined) {
        return h.nav
          .class('bottom-bar')
          .attr('aria-label', 'Navigation')
          .children(
            platformLinks(route, admin, 'Apps').map((link) =>
              link === 'pending'
                ? // Platform's place, unseen, until the session says who's here: the bar's items keep
                  // their widths.
                  bottomPlace(h, 'Platform')
                : bottomLink(h, link),
            ),
            account('bar'),
          );
      }
      return phoneNav(h, nav, model, [
        ...platformRows(h, platformLinks(route, admin, 'All apps'), 'row'),
        account('sidebar'),
      ]);
    }

    const rail = look === 'rail';
    return h.nav
      .class('nav')
      .attrs({ 'aria-label': 'Navigation', 'data-rail': rail ? '' : undefined })
      .children(
        h.div.class('nav-head').children(
          ScopeSwitcher(h, { key: 'scope', props: { route, look: rail ? 'rail' : 'sidebar' } }),
          h.button
            .key('search')
            .class(rail ? 'nav-item' : 'nav-search')
            .attrs({
              type: 'button',
              'aria-label': 'Search or run',
              title: rail ? `Search or run (${withMod('K')})` : undefined,
              'aria-keyshortcuts': 'Meta+K Control+K',
            })
            .on('click', NavigationMessage.ClickedSearch())
            .children(
              Icon(h, 'search'),
              ...(rail ? [] : [h.span.children('Search or run…'), Kbd(h, withMod('K'))]),
            ),
        ),
        h.div
          .class('nav-list')
          .onMount(SlideRows({}))
          .children(
            nav !== undefined
              ? appRows(h, nav, model, rail)
              : platformRows(h, platformLinks(route, admin, 'Apps'), rail ? 'rail' : 'row'),
          ),
        h.div
          .class('nav-foot')
          .children(
            nav === undefined
              ? null
              : platformRows(h, platformLinks(route, admin, 'All apps'), rail ? 'rail' : 'row'),
            account(rail ? 'rail' : 'sidebar'),
          ),
      );
  },
});

/** An item's place in the bar, unseen, until it's known whether it's there. */
const bottomPlace = (h: H, label: string) =>
  h.div
    .key(`pending:${label}`)
    .class('bottom-item invisible')
    .attr('aria-hidden', 'true')
    .children(h.span.children(label));

const bottomLink = (h: H, link: NavLink) =>
  h.a
    .key(link.key)
    .class('bottom-item')
    .attrs({
      href: link.href,
      'aria-current': link.current ? 'page' : undefined,
      'aria-label':
        link.attention === undefined || link.attention.open === 0
          ? link.warn === undefined
            ? undefined
            : `${link.label}, ${link.warn.toLowerCase()}`
          : `${link.label}, ${attentionSaid(link.attention)}`,
    })
    .on('click', NavigationMessage.ClickedLink())
    .children(
      Icon(h, link.icon),
      h.span.children(link.label),
      link.warn === undefined
        ? null
        : h.span.class('nav-pip').attrs({ 'aria-hidden': 'true', 'data-warn': '' }),
      link.attention === undefined || link.attention.open === 0
        ? null
        : h.span
            .class('badge')
            .attrs({
              'data-count': '',
              'data-firing': link.attention.firing ? '' : undefined,
              'aria-hidden': 'true',
            })
            .children(String(link.attention.open)),
    );

/**
 * The pages a phone's bar holds beside More, which has them all: always five things, so none moves under
 * a thumb as the stage's parts are read. A stage without a database has its deployments there.
 */
const BOTTOM: ReadonlyArray<AppNavTag> = ['Overview', 'Issues', 'Database', 'Logs'];
const NO_DATABASE: AppNavTag = 'Deployments';
const BOTTOM_UNDEPLOYED: ReadonlyArray<AppNavTag> = ['Deployments', 'Settings'];

/** A phone's bar of an app's busiest pages, and More: every page in a sheet from the bottom. */
const phoneNav = <C extends View.Children<typeof NavigationMessage.Type>>(
  h: H,
  nav: AppNav,
  model: {
    readonly opened: ReadonlyArray<string>;
    readonly closed: ReadonlyArray<string>;
    readonly sheet: boolean;
    readonly followed: boolean;
  },
  platform: C,
) => {
  const items = nav.sections.flatMap((section) => section.items);
  const linkTo = (tag: AppNavTag): NavLink | undefined => {
    const item = items.find((each) => each.tag === tag);
    return item === undefined ? undefined : { ...linkOf(nav, item), label: tag };
  };
  const barred = (nav.undeployed ? BOTTOM_UNDEPLOYED : BOTTOM).map((tag) => ({
    tag,
    link: linkTo(tag) ?? (nav.known ? linkTo(NO_DATABASE) : undefined),
  }));
  const elsewhere = !barred.some(({ link }) => link?.current === true);
  return PhoneSheet(h, {
    open: model.sheet,
    onOpen: NavigationMessage.RequestedSheet({ open: true }),
    onClose: NavigationMessage.RequestedSheet({ open: false }),
    returnsFocus: !model.followed,
    holds: (sheet) => [
      sheet.title(h.h2.class('sr-only')).children('Pages'),
      sheet
        .content(h.div.class('psheet-nav'))
        .children(appRows(h, nav, model, false), h.div.class('menu-sep'), platform),
    ],
    view: (sheet, panel) =>
      h.nav
        .class('bottom-bar')
        .attr('aria-label', 'Navigation')
        .children(
          barred.map(({ tag, link }) => (link === undefined ? bottomPlace(h, tag) : bottomLink(h, link))),
          sheet
            .trigger(
              h.button
                .class('bottom-item')
                .attrs({ type: 'button', 'aria-current': elsewhere ? 'page' : undefined }),
            )
            .children(Icon(h, 'ellipsis'), h.span.children('More')),
          panel,
        ),
  });
};

const NavFlyoutMessage = UiSchema.TaggedEnum({ RequestedOpen: {}, RequestedClose: {}, Picked: {} });
const NavFlyoutEvents = UiSchema.TaggedEnum({ Navigated: {} });

/** A section of the rail: its icon opens its pages beside it, on hover, a press or Enter. */
const NavFlyout = Html.component({
  name: 'NavFlyout',
  props: Schema.Struct({
    label: Schema.String,
    icon: Schema.String,
    current: Schema.Boolean,
    links: Schema.Array(
      Schema.Struct({
        key: Schema.String,
        label: Schema.String,
        href: Schema.String,
        current: Schema.Boolean,
        warn: Schema.optional(Schema.String),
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
    const { label, links, current } = h.props;
    const warn = links.find((link) => link.warn !== undefined)?.warn;
    return Menu(h, {
      props: {
        open: model.open,
        items: links.map((l) => ({ value: l.key, label: l.label })),
        side: 'right',
        align: 'start',
        sideOffset: 16,
        alignOffset: -4,
        openOnHover: true,
        delay: 60,
        closeDelay: 120,
        modal: false,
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
                'aria-label': warn === undefined ? label : `${label}, ${warn.toLowerCase()}`,
                'data-here': current ? '' : undefined,
              }),
            })
            .children(
              Icon(h, h.props.icon as IconName),
              warn === undefined
                ? null
                : h.span.class('nav-pip').attrs({ 'aria-hidden': 'true', 'data-warn': '' }),
            ),
          menu.positioner(h.div.class('menu-positioner')).children(
            menu.popup(h.div.class('pop nav-flyout')).children(
              h.div.class('menu-label').children(label),
              links.map((link) =>
                menu
                  .linkItem({
                    element: h.a
                      .key(link.key)
                      .class('menu-item')
                      .attrs({
                        href: link.href,
                        'aria-current': link.current ? 'page' : undefined,
                        'aria-label':
                          link.warn === undefined ? undefined : `${link.label}, ${link.warn.toLowerCase()}`,
                      }),
                    value: link.key,
                  })
                  .children(
                    h.span.class('flex-1').children(link.label),
                    link.warn === undefined ? null : h.span.class('nav-dot').attr('aria-hidden', 'true'),
                    link.current ? Icon(h, 'check') : null,
                  ),
              ),
            ),
          ),
        ),
    });
  },
});
