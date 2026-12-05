/**
 * The top bar over the page: the navigation's toggle and where you are in the
 * app (Observability / Traces), then the page's controls, the time window with
 * its auto-refresh only on pages that read one, and the alerts and help
 * drawers. On a phone the app and stage take the breadcrumb's place, and a
 * section's pages sit in tabs under the bar. When reads fail it says so here,
 * once, in the bar's own row (`ReadsNotice`), with which and a Retry.
 */
import type { AppSummary, DeploymentRecord } from '@ericminassian/platform-core';
import { Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { DialogTrigger } from 'effect/ui/kit';
import { failureOf } from '#domain/errors';
import { shortId, shortTraceId } from '#domain/format';
import { ACCESS_ITEM, listedPages, navItemOf, navTagOf, sectionOf } from '#domain/nav';
import { REFRESH_INTERVALS } from '#domain/prefs';
import { ApiStatus } from '../api/ApiActivity.ts';
import { appsHref, hereOf, orgsHref, pageHref, settingsHref, stageOf, timeOf } from '../links.ts';
import { ListAlertRules } from '../queries/alerts.ts';
import { GetAppSummary, ListApps } from '../queries/apps.ts';
import { GetDeployment } from '../queries/deployments.ts';
import { RefreshWindow } from '../queries/refresh.ts';
import { GetTrace } from '../queries/traces.ts';
import { AppRoute, type AppPageRoute, isAppPage, isTimed } from '../routes.ts';
import { Icon } from '../ui/Icon.ts';
import { MenuButton, type MenuEntry } from '../ui/MenuButton.ts';
import { Button, CountBadge, IconButton, Skeleton } from '../ui/parts.ts';
import { withMod } from '../ui/shortcut.ts';
import { ConsoleKey, ConsoleMessage } from './ConsoleKey.ts';
import { drawerId } from './Drawers.ts';
import { ReadsNotice } from './ReadsNotice.ts';
import { ScopeSwitcher } from './ScopeSwitcher.ts';
import { isUnknownApp, liveArgs, Remembered, stagePages } from './stagePages.ts';
import { TimePicker } from './TimePicker.ts';

export const Drawer = Schema.Literals(['alerts', 'help']);
export type Drawer = typeof Drawer.Type;

const ToolbarMessage = UiSchema.TaggedEnum({
  ClickedNavToggle: {},
  ClickedSearch: {},
  ClickedDrawer: { drawer: Drawer },
  ClickedRefresh: {},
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
    /** The pages this browser remembered of each app/stage when the console loaded. */
    pages: Remembered,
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
    // The trace page's own read (the same arguments, so the same request): whether its id is found.
    trace: {
      query: GetTrace,
      args: ({ props }) => {
        const route = props.route;
        if (route._tag !== 'Trace') return undefined;
        const { app, trace } = route.params;
        const at = route.search.at;
        return { app, stage: stageOf(route), trace, ...(at === undefined ? {} : { at }) };
      },
    },
  },
}).make({
  init: () => null,
  update: {
    ClickedNavToggle: ($) => $.emit(ToolbarEvents.RequestedToggleNav()),
    ClickedSearch: ($) => $.emit(ToolbarEvents.RequestedSearch()),
    ClickedDrawer: ($, { drawer }) => $.emit(ToolbarEvents.RequestedDrawer({ drawer })),
    ClickedRefresh: ($) => $.run(RefreshWindow.make()),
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
    // An app that doesn't exist has no window to pick or sections to list: its page says it's not found.
    const unknown = isUnknownApp(route, h.queries.summary);
    // A trace that isn't found is named as it was typed, as its page names it: its short form
    // could be any trace's.
    const trace = h.queries.trace;
    const missing = AsyncResult.isSuccess(trace)
      ? trace.value.events.length === 0
      : AsyncResult.isFailure(trace) && failureOf(trace)?.kind === 'not_found';
    const crumbs = unknown
      ? [{ label: 'Apps', href: appsHref(hereOf(route)) }, { label: 'Not found' }]
      : crumbsOf(route, missing);
    return h.div.class('topbar-wrap').children(
      h.header.class('topbar').children(
        IconButton(h, { icon: 'side-bar', label: 'Navigation' })
          .class('topbar-desk')
          .attrs({ title: `Navigation (${withMod('B')})`, 'aria-keyshortcuts': 'Meta+B Control+B' })
          .on('click', ToolbarMessage.ClickedNavToggle()),
        h.span.class('topbar-sep topbar-desk').attr('aria-hidden', 'true'),
        breadcrumbs(h, crumbs),
        h.div.class('topbar-phone topbar-scope').children(
          ScopeSwitcher(h, {
            key: 'scope',
            props: { route, look: 'bar' },
          }),
        ),
        // The bar's spacer: the notice appears at its right end, in room that was already free.
        ReadsNotice(h, { key: 'reads', props: { status } }),
        h.props.timed && !unknown && isTimed(route)
          ? [
              TimePicker(h, { key: 'time', props: { route } }),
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
          .attrs({ 'aria-label': 'Search', title: `Search (${withMod('K')})` })
          .on('click', ToolbarMessage.ClickedSearch()),
        // The drawers' triggers: a press on one isn't a press outside its drawer, and focus comes back to it.
        DialogTrigger(h, {
          element: h.button.class('btn relative').attrs({
            'data-variant': 'icon',
            'aria-label': firing > 0 ? `Alerts, ${firing} firing` : 'Alerts',
            title: 'Alerts',
          }),
          props: { open: drawer === 'alerts', popupId: drawerId('alerts') },
          onPress: ToolbarMessage.ClickedDrawer({ drawer: 'alerts' }),
        }).children(
          Icon(h, 'notification'),
          firing > 0
            ? h.span.class('absolute -top-0.5 -right-0.5').children(CountBadge(h, firing, 'firing'))
            : null,
        ),
        DialogTrigger(h, {
          element: h.button
            .class('btn topbar-help')
            .attrs({ 'data-variant': 'icon', 'aria-label': 'Help', title: 'Help' }),
          props: { open: drawer === 'help', popupId: drawerId('help') },
          onPress: ToolbarMessage.ClickedDrawer({ drawer: 'help' }),
        }).children(Icon(h, 'support')),
      ),
      isAppPage(route) && !unknown ? sectionTabs(h, route, h.queries, h.props.pages) : null,
    );
  },
});

/**
 * The one thing of a list a page shows, as its page's title names it: an id, a flag's name; one
 * that's `missing`, whole, as the not-found page shows it.
 */
const thingOf = (route: AppRoute, missing: boolean): string =>
  // As the trace's page titles it (`shortTraceId`).
  route._tag === 'Trace'
    ? missing
      ? route.params.trace
      : shortTraceId(route.params.trace)
    : route._tag === 'Deployment'
      ? shortId(route.params.deployment)
      : // Sixteen characters, whole on the session's page too.
        route._tag === 'Session'
        ? route.params.sid
        : route._tag === 'Flag'
          ? route.params.flag
          : '';

interface Crumb {
  readonly label: string;
  readonly href?: string;
}

/** Where you are in the app (the scope switcher says which app): its section, its page, the one thing. */
const crumbsOf = (route: AppRoute, missing: boolean): readonly Crumb[] => {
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
      return [
        ...head,
        { label: item.label, href: pageHref(app, item.tag, here) },
        { label: thingOf(route, missing) },
      ];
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
  remembered: Remembered,
) => {
  const current = navTagOf(route._tag);
  const shown = stagePages(route, queries, remembered).shown;
  const section = listedPages(shown, current).find((s) => s.items.some((item) => item.tag === current));
  if (section === undefined) return null;
  // Its other pages wait on the stage's parts (Resources): the row holds its place with shimmers,
  // so the page under it doesn't move down when they land.
  if (shown === undefined && section.items.length < (sectionOf(route._tag)?.items.length ?? 0)) {
    return h.div
      .class('section-tabs tabs topbar-phone')
      .attr('aria-hidden', 'true')
      .children(
        ['a', 'b', 'c'].map((k) =>
          h.span.key(`pending:${k}`).class('tab').children(Skeleton(h, 'my-1 h-3 w-14')),
        ),
      );
  }
  if (section.items.length < 2) return null;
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
