/**
 * The toolbar: one slim row over the page. The navigation toggle, where you
 * are (app / stage / list / item), the time window with its auto-refresh and
 * refresh, search (⌘K), the drawers' triggers and the account menu. When the
 * API stops answering it says so here, once, with Retry.
 */
import type { MeResponse } from '@ericminassian/platform-core';
import { Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { shortId } from '#domain/format';
import { navItemOf } from '#domain/nav';
import { REFRESH_INTERVALS } from '#domain/prefs';
import { timeFormat } from '#domain/time';
import { ApiStatus } from '../api/ApiActivity.ts';
import { appsHref, hereOf, orgsHref, pageHref, stageOf, timeOf } from '../links.ts';
import { ListAlertRules } from '../queries/alerts.ts';
import { RefreshWindow, RetryReads } from '../queries/refresh.ts';
import { GetMe } from '../queries/session.ts';
import { AppRoute, isAppPage, isTimed } from '../routes.ts';
import { Icon } from '../ui/Icon.ts';
import { MenuButton, type MenuEntry } from '../ui/MenuButton.ts';
import { Button, CountBadge, IconButton } from '../ui/parts.ts';
import { AccountMenu } from './AccountMenu.ts';
import { ConsoleKey, ConsoleMessage } from './ConsoleKey.ts';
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
    me: { query: GetMe, args: () => ({}) },
    rules: {
      query: ListAlertRules,
      args: ({ props }) =>
        isAppPage(props.route) ? { app: props.route.params.app, stage: stageOf(props.route) } : undefined,
    },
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
    const me: MeResponse | undefined = AsyncResult.isSuccess(h.queries.me) ? h.queries.me.value : undefined;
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
    return h.header.class('toolbar').children(
      IconButton(h, { icon: 'side-bar', label: 'Navigation' })
        .attr('aria-keyshortcuts', 'Meta+B Control+B')
        .on('click', ToolbarMessage.ClickedNavToggle()),
      breadcrumbs(h, route),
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
                    h.span.attr('data-wide', '').children(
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
            h.span.key('sep').class('toolbar-sep').attr('aria-hidden', 'true'),
          ]
        : null,
      Button(h, { variant: 'icon', icon: 'search' })
        .attrs({ 'aria-label': 'Search', title: 'Search (⌘K)', 'aria-keyshortcuts': 'Meta+K Control+K' })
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
      me === undefined
        ? h.span.class('skeleton size-7 rounded-full')
        : AccountMenu(h, { key: 'account', props: { me } }),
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

/** Where you are: the app, its stage when not prod, the list, the page or the one thing. */
const breadcrumbs = (h: Html.H<typeof ToolbarMessage.Type>, route: AppRoute) => {
  const here = hereOf(route);
  const crumbs: Array<{ readonly label: string; readonly href?: string }> = [];
  if (isAppPage(route)) {
    const app = route.params.app;
    const stage = stageOf(route);
    crumbs.push({ label: app, href: pageHref(app, 'Overview', here) });
    if (stage !== 'prod') crumbs.push({ label: stage, href: pageHref(app, 'Overview', here) });
    const item = navItemOf(route._tag);
    if (route._tag === 'AppNotFound') crumbs.push({ label: 'Not found' });
    else if (item !== undefined && item.tag !== route._tag) {
      crumbs.push({ label: item.label, href: pageHref(app, item.tag, here) });
      crumbs.push({ label: thingOf(route) });
    } else if (item !== undefined) crumbs.push({ label: item.label });
  } else if (route._tag === 'Apps') crumbs.push({ label: 'Apps' });
  else if (route._tag === 'Orgs') crumbs.push({ label: 'Orgs' });
  else if (route._tag === 'Org')
    crumbs.push({ label: 'Orgs', href: orgsHref(here) }, { label: route.params.org });
  else if (route._tag === 'Platform') crumbs.push({ label: 'Platform' });
  else crumbs.push({ label: 'Apps', href: appsHref(here) }, { label: 'Not found' });
  return h.nav
    .class('crumbs')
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
                : h.a.class('link').attr('href', crumb.href).children(crumb.label),
            ),
        ),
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
      Button(h).on('click', ToolbarMessage.ClickedRetry()).children('Retry'),
    );
