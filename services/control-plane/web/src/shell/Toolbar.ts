/**
 * The top bar over the page: the navigation's toggle and where you are in the
 * app (Observability / Traces), then the page's controls, the time window with
 * its auto-refresh only on pages that read one, and the alerts and help
 * drawers. On a phone the app and stage take the breadcrumb's place, and a
 * section's pages sit in tabs under the bar. When the API stops answering it
 * says so here, once, with Retry.
 */
import type { AppSummary, DeploymentRecord } from '@ericminassian/platform-core';
import { Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { shortId } from '#domain/format';
import { ACCESS_ITEM, listedPages, navItemOf, navTagOf, sectionOf } from '#domain/nav';
import { REFRESH_INTERVALS } from '#domain/prefs';
import { timeFormat } from '#domain/time';
import { ApiStatus } from '../api/ApiActivity.ts';
import { appsHref, hereOf, orgsHref, pageHref, settingsHref, stageOf, timeOf } from '../links.ts';
import { ListAlertRules } from '../queries/alerts.ts';
import { GetAppSummary, ListApps } from '../queries/apps.ts';
import { GetDeployment } from '../queries/deployments.ts';
import { RefreshWindow, RetryReads } from '../queries/refresh.ts';
import { AppRoute, type AppPageRoute, isAppPage, isTimed } from '../routes.ts';
import { Icon } from '../ui/Icon.ts';
import { MenuButton, type MenuEntry } from '../ui/MenuButton.ts';
import { Button, CountBadge, IconButton } from '../ui/parts.ts';
import { ConsoleKey, ConsoleMessage } from './ConsoleKey.ts';
import { ScopeSwitcher } from './ScopeSwitcher.ts';
import { liveArgs, stagePages } from './stagePages.ts';
import { AtLeastSchema, TimePicker } from './TimePicker.ts';

export const Drawer = Schema.Literals(['alerts', 'help']);
export type Drawer = typeof Drawer.Type;

const ToolbarMessage = UiSchema.TaggedEnum({
  ClickedNavToggle: {},
  ClickedSearch: {},
  ClickedDrawer: { drawer: Drawer },
  ClickedRefresh: {},
  ClickedRetry: {},
  PickedRefreshInterval: { value: Schema.String },
});

export const ToolbarEvents = UiSchema.TaggedEnum({
  RequestedToggleNav: {},
  RequestedSearch: {},
  RequestedDrawer: { drawer: Drawer },
});

export const Toolbar = Html.component({
  name: 'Toolbar',
  props: Schema.Struct({
    route: AppRoute,
    drawer: Schema.NullOr(Drawer),
    status: ApiStatus,
    /** The page reads the time window: the picker shows. */
    timed: Schema.Boolean,
    atLeast: Schema.optional(AtLeastSchema),
  }),
  model: Schema.Null,
  message: ToolbarMessage,
  events: ToolbarEvents,
  reads: { prefs: ConsoleKey },
  queries: {
    rules: {
      query: ListAlertRules,
      args: ({ props }) =>
        isAppPage(props.route) ? { app: props.route.params.app, stage: stageOf(props.route) } : undefined,
    },
    apps: { query: ListApps, args: () => ({}) },
    summary: {
      query: GetAppSummary,
      args: ({ props }) => (isAppPage(props.route) ? { app: props.route.params.app } : undefined),
    },
    live: { query: GetDeployment, args: ({ props, queries }) => liveArgs(props.route, queries.summary) },
  },
}).make({
  init: () => null,
  update: {
    ClickedNavToggle: ($) => $.emit(ToolbarEvents.RequestedToggleNav()),
    ClickedSearch: ($) => $.emit(ToolbarEvents.RequestedSearch()),
    ClickedDrawer: ($, { drawer }) => $.emit(ToolbarEvents.RequestedDrawer({ drawer })),
    ClickedRefresh: ($) => $.run(RefreshWindow.make()),
    ClickedRetry: ($) => $.run(RetryReads.make()),
    PickedRefreshInterval: ($, { value }) => {
      const refreshMs = REFRESH_INTERVALS.find((r) => String(r.value) === value)?.value;
      return refreshMs === undefined
        ? $.model
        : $.send(ConsoleKey, ConsoleMessage.ChangedPrefs({ prefs: { ...$.reads.prefs, refreshMs } }));
    },
  },
  view: (h) => {
    const { route, status, drawer } = h.props;
    const prefs = h.reads.prefs;
    const time = timeOf(route);
    const live = time.from === undefined || time.to === undefined;
    const firing =
      isAppPage(route) && AsyncResult.isSuccess(h.queries.rules)
        ? h.queries.rules.value.filter((r) => r.stage === stageOf(route) && r.state === 'alarm').length
        : 0;
    const refreshEntries: MenuEntry[] = REFRESH_INTERVALS.map((r) => ({
      value: String(r.value),
      label: r.value === 0 ? 'Off' : `Every ${r.label}`,
      ...(r.value === prefs.refreshMs ? { selected: true } : {}),
    }));
    const interval = REFRESH_INTERVALS.find((r) => r.value === prefs.refreshMs)?.label ?? 'Off';
    const crumbs = crumbsOf(route);
    return h.div.class('topbar-wrap').children(
      h.header.class('topbar').children(
        IconButton(h, { icon: 'side-bar', label: 'Navigation' })
          .class('topbar-desk')
          .attr('aria-keyshortcuts', 'Meta+B Control+B')
          .on('click', ToolbarMessage.ClickedNavToggle()),
        h.span.class('topbar-sep topbar-desk').attr('aria-hidden', 'true'),
        breadcrumbs(h, crumbs),
        h.div.class('topbar-phone topbar-scope').children(
          ScopeSwitcher(h, {
            key: 'scope',
            props: { route, look: 'bar' },
          }),
        ),
        h.span.class('flex-1'),
        status.failing === null ? null : apiNotice(h, status, prefs.utc),
        h.props.timed && isTimed(route)
          ? [
              TimePicker(h, {
                key: 'time',
                props: { route, ...(h.props.atLeast === undefined ? {} : { atLeast: h.props.atLeast }) },
              }),
              live
                ? h.div
                    .key('refresh')
                    .class('flex items-center')
                    .children(
                      IconButton(h, {
                        icon: 'refresh',
                        label: status.busy ? 'Refreshing' : 'Refresh',
                        spinning: status.busy,
                      })
                        .attr('aria-busy', status.busy ? 'true' : undefined)
                        .on('click', ToolbarMessage.ClickedRefresh()),
                      h.span.class('topbar-desk').children(
                        MenuButton(h, {
                          key: 'refresh-interval',
                          props: {
                            entries: refreshEntries,
                            text: interval,
                            label: `Auto-refresh: ${interval === 'Off' ? 'off' : `every ${interval}`}`,
                            look: 'link',
                            align: 'end',
                            heading: 'Auto-refresh',
                          },
                          onEmit: { Picked: ({ value }) => ToolbarMessage.PickedRefreshInterval({ value }) },
                        }),
                      ),
                    )
                : null,
              h.span.key('sep').class('topbar-sep').attr('aria-hidden', 'true'),
            ]
          : null,
        Button(h, { variant: 'icon', icon: 'search' })
          .class('topbar-phone')
          .attrs({ 'aria-label': 'Search', title: 'Search (⌘K)' })
          .on('click', ToolbarMessage.ClickedSearch()),
        h.button
          .class('btn relative')
          .attrs({
            type: 'button',
            'data-variant': 'icon',
            'aria-label': firing > 0 ? `Alerts, ${firing} firing` : 'Alerts',
            title: 'Alerts',
            'aria-expanded': drawer === 'alerts' ? 'true' : 'false',
          })
          .on('click', ToolbarMessage.ClickedDrawer({ drawer: 'alerts' }))
          .children(
            Icon(h, 'notification'),
            firing > 0
              ? h.span.class('absolute -top-0.5 -right-0.5').children(CountBadge(h, firing, 'firing'))
              : null,
          ),
        IconButton(h, { icon: 'support', label: 'Help' })
          .attr('aria-expanded', drawer === 'help' ? 'true' : 'false')
          .on('click', ToolbarMessage.ClickedDrawer({ drawer: 'help' })),
      ),
      isAppPage(route) ? sectionTabs(h, route, h.queries) : null,
    );
  },
});

/** The one thing of a list a page shows, as its list names it: a short id, a flag's name. */
const thingOf = (route: AppRoute): string =>
  // A trace id's random part leads (W3C); `shortId` keeps an id's end.
  route._tag === 'Trace'
    ? route.params.trace.slice(0, 8)
    : route._tag === 'Deployment'
      ? shortId(route.params.deployment)
      : route._tag === 'Session'
        ? shortId(route.params.sid)
        : route._tag === 'Flag'
          ? route.params.flag
          : '';

interface Crumb {
  readonly label: string;
  readonly href?: string;
}

/** Where you are in the app (the scope switcher says which app): its section, its page, the one thing. */
const crumbsOf = (route: AppRoute): readonly Crumb[] => {
  const here = hereOf(route);
  if (isAppPage(route)) {
    const app = route.params.app;
    if (route._tag === 'AppNotFound') return [{ label: 'Not found' }];
    const item = navItemOf(route._tag);
    const section = sectionOf(route._tag);
    if (item === undefined) return [];
    const head: Crumb[] =
      section !== undefined && section.label !== item.label ? [{ label: section.label }] : [];
    if (route._tag === 'Settings') {
      return [...head, { label: route.search.tab === 'access' ? ACCESS_ITEM.label : item.label }];
    }
    if (item.tag !== route._tag) {
      return [...head, { label: item.label, href: pageHref(app, item.tag, here) }, { label: thingOf(route) }];
    }
    return [...head, { label: item.label }];
  }
  if (route._tag === 'Apps') return [{ label: 'Apps' }];
  if (route._tag === 'Orgs') return [{ label: 'Orgs' }];
  if (route._tag === 'Org') return [{ label: 'Orgs', href: orgsHref(here) }, { label: route.params.org }];
  if (route._tag === 'Platform') return [{ label: 'Platform' }];
  return [{ label: 'Apps', href: appsHref(here) }, { label: 'Not found' }];
};

const breadcrumbs = (h: Html.H<typeof ToolbarMessage.Type>, crumbs: readonly Crumb[]) =>
  h.nav
    .class('crumbs topbar-desk')
    .attr('aria-label', 'Breadcrumbs')
    .children(
      h.ol.children(
        crumbs.map((crumb, i) =>
          h.li
            .key(`${i}`)
            .children(
              crumb.href === undefined || i === crumbs.length - 1
                ? h.span
                    .attr('aria-current', i === crumbs.length - 1 ? 'page' : undefined)
                    .children(crumb.label)
                : h.a.class('crumb-link').attr('href', crumb.href).children(crumb.label),
            ),
        ),
      ),
    );

/** On a phone, the pages of the section you're in, as tabs under the bar. */
const sectionTabs = (
  h: Html.H<typeof ToolbarMessage.Type>,
  route: AppPageRoute,
  queries: {
    readonly summary: AsyncResult.AsyncResult<AppSummary, unknown>;
    readonly apps: AsyncResult.AsyncResult<ReadonlyArray<AppSummary>, unknown>;
    readonly live: AsyncResult.AsyncResult<DeploymentRecord, unknown>;
  },
) => {
  const current = navTagOf(route._tag);
  const section = listedPages(stagePages(route, queries, {}).shown, current).find((s) =>
    s.items.some((item) => item.tag === current),
  );
  if (section === undefined || section.items.length < 2) return null;
  const here = hereOf(route);
  const app = route.params.app;
  const tab = route._tag === 'Settings' ? (route.search.tab ?? 'general') : undefined;
  const tabs = section.items.flatMap((item) => {
    const tabOf = {
      label: item.label,
      href: pageHref(app, item.tag, here),
      current: item.tag === current && tab !== 'access',
    };
    return item.tag === 'Settings'
      ? [
          tabOf,
          { label: ACCESS_ITEM.label, href: settingsHref(app, here, 'access'), current: tab === 'access' },
        ]
      : [tabOf];
  });
  return h.nav
    .class('section-tabs tabs topbar-phone')
    .attr('aria-label', section.label)
    .children(
      tabs.map((t) =>
        h.a
          .key(t.label)
          .class('tab')
          .attrs({ href: t.href, 'aria-current': t.current ? 'page' : undefined })
          .children(t.label),
      ),
    );
};

/** The API stopped answering: what's on screen is as of when it last did. */
const apiNotice = (h: Html.H<typeof ToolbarMessage.Type>, status: ApiStatus, utc: boolean) =>
  h.div
    .class('api-notice')
    .attr('role', 'status')
    .children(
      Icon(h, 'status-warning', 's'),
      h.span.children(
        status.failing === 'offline' ? "Can't reach the API" : 'Some reads failed',
        status.dataFrom === null
          ? null
          : ` · as of ${timeFormat(utc, { hour: '2-digit', minute: '2-digit' })(status.dataFrom)}`,
      ),
      Button(h, { size: 's' }).on('click', ToolbarMessage.ClickedRetry()).children('Retry'),
    );
