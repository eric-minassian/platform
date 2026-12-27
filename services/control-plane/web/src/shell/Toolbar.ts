/**
 * The top bar over the page: the sidebar's fold, where you are (the app, its
 * list, and the one thing this page is about, with the others of its list
 * beside it), then what acts on the page as a whole: the time window where it
 * reads one, Copy link on one thing's page, and Help. When reads fail it says
 * so here, once (`ReadsNotice`).
 *
 * On a phone the bar is the scope switcher (the app, its stage and the page)
 * and Search, and one thing's page has a row under it: back to its list, and
 * the others beside its name.
 */
import type { AlertRule, DeploymentRecord, Issue, SessionResponse } from '@ericminassian/platform-core';
import { Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, Component, UiSchema, type View } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { ToastProvider } from 'effect/ui/kit';
import { comparisonName, deploymentTitle } from '#domain/deployments';
import { type ApiFailure, failureOf } from '#domain/errors';
import { visitorName } from '#domain/format';
import { issueListed, issueTitle } from '#domain/issues';
import { lastTwo } from '#domain/markers';
import { ApiStatus } from '../api/ApiActivity.ts';
import { appsHref, hereOf, stageOf } from '../links.ts';
import { ListAlertRules } from '../queries/alerts.ts';
import { GetAppSummary } from '../queries/apps.ts';
import { GetIssue, ListIssues } from '../queries/changes.ts';
import { GetDeployment, ListDeployments } from '../queries/deployments.ts';
import { GetSession, sessionAround } from '../queries/sessions.ts';
import { GetTrace } from '../queries/trace.ts';
import { AppRoute, isAppPage, isTimed, openRuleOf } from '../routes.ts';
import { CopyText } from '../ui/clipboard.ts';
import { heldBoxes, HoldsBoxes } from '../ui/held.ts';
import { Icon } from '../ui/Icon.ts';
import { Button, IconButton, Skeleton } from '../ui/parts.ts';
import { withMod } from '../ui/shortcut.ts';
import { WhyOff } from '../ui/WhyOff.ts';
import { type Crumb, crumbsOf, isComparingDeploys, type LeafName, windowOf } from './chrome.ts';
import { SHELL_CODE } from './code.ts';
import { isItemRoute, type ItemLook, itemOf, type ItemRoute, switcherFace, switcherTrigger } from './item.ts';
import { ReadsNotice } from './ReadsNotice.ts';
import { ScopeSwitcher } from './ScopeSwitcher.ts';
import { isUnknownApp } from './stagePages.ts';
import { TimePicker } from './TimePicker.ts';

const ItemSwitcher = Component.lazy('ItemSwitcher', () =>
  SHELL_CODE.ItemSwitcher().then((m) => m.ItemSwitcher),
);

const ToolbarMessage = UiSchema.TaggedEnum({
  ClickedNavToggle: {},
  ClickedSearch: {},
  ClickedHelp: {},
  ClickedCopyLink: {},
  CompletedCopyLink: { copied: Schema.Boolean },
});

export const ToolbarEvents = UiSchema.TaggedEnum({
  RequestedToggleNav: {},
  RequestedSearch: {},
  RequestedHelp: {},
});

export const Toolbar = Html.component({
  name: 'Toolbar',
  props: Schema.Struct({
    route: AppRoute,
    status: ApiStatus,
    phone: Schema.Boolean,
    /** The sidebar is folded to its rail. */
    folded: Schema.Boolean,
    /** Help is open. */
    help: Schema.Boolean,
  }),
  model: Schema.Null,
  message: ToolbarMessage,
  events: ToolbarEvents,
  queries: {
    summary: {
      query: GetAppSummary,
      args: ({ props }) => (isAppPage(props.route) ? { app: props.route.params.app } : undefined),
    },
    // The trace page's own read (the same arguments, so the same request): whether its id is found.
    // None of the reads that name a page keep the last one's: it would be this one's name.
    trace: {
      query: GetTrace,
      dropPrevious: true,
      args: ({ props }) => {
        const route = props.route;
        if (route._tag !== 'Trace') return undefined;
        const { app, trace } = route.params;
        const at = route.search.at;
        return { app, stage: stageOf(route), trace, ...(at === undefined ? {} : { at }) };
      },
    },
    // Likewise what an issue, a deployment or a session is called: their addresses have only ids.
    issue: {
      query: GetIssue,
      dropPrevious: true,
      args: ({ props: { route } }) =>
        route._tag === 'Issue'
          ? { app: route.params.app, stage: stageOf(route), id: route.params.issue }
          : undefined,
    },
    deployment: {
      query: GetDeployment,
      dropPrevious: true,
      args: ({ props: { route } }) =>
        route._tag === 'Deployment' ? { id: route.params.deployment } : undefined,
    },
    // Their lists, which the switcher reads too: opened from one, an item's name is known at once.
    issues: {
      query: ListIssues,
      args: ({ props: { route } }) =>
        route._tag === 'Issue' ? { app: route.params.app, status: 'open' as const } : undefined,
    },
    listed: {
      query: ListDeployments,
      args: ({ props: { route } }) => (route._tag === 'Deployment' ? { app: route.params.app } : undefined),
    },
    session: {
      query: GetSession,
      dropPrevious: true,
      args: ({ props: { route } }) =>
        route._tag === 'Session' && route.search.at !== undefined
          ? {
              app: route.params.app,
              stage: stageOf(route),
              sid: route.params.sid,
              ...sessionAround(route.search.at),
            }
          : undefined,
    },
    rules: {
      query: ListAlertRules,
      args: ({ props: { route } }) =>
        route._tag === 'Metrics' && openRuleOf(route.search) !== undefined
          ? { app: route.params.app }
          : undefined,
    },
    // Whether the stage has two deployments for its board to compare.
    deployments: {
      query: ListDeployments,
      args: ({ props: { route } }) =>
        isAppPage(route) && isComparingDeploys(route)
          ? { app: route.params.app, stage: stageOf(route) }
          : undefined,
    },
    // The two a comparison is of: it's named by their stages, or by their ids on one stage.
    head: {
      query: GetDeployment,
      dropPrevious: true,
      args: ({ props: { route } }) =>
        route._tag === 'Compare' && route.search.head !== undefined ? { id: route.search.head } : undefined,
    },
    base: {
      query: GetDeployment,
      dropPrevious: true,
      args: ({ props: { route } }) =>
        route._tag === 'Compare' && route.search.base !== undefined ? { id: route.search.base } : undefined,
    },
  },
}).make({
  init: () => null,
  update: {
    ClickedNavToggle: ($) => $.emit(ToolbarEvents.RequestedToggleNav()),
    ClickedSearch: ($) => $.emit(ToolbarEvents.RequestedSearch()),
    ClickedHelp: ($) => $.emit(ToolbarEvents.RequestedHelp()),
    // The address as it is now, filters and window included, written while the click still counts as
    // the viewer's (the clipboard asks for that).
    ClickedCopyLink: ($) =>
      $.run(
        CopyText.make({ text: globalThis.location?.href ?? '' }).pipe(
          Command.map((copied) => ToolbarMessage.CompletedCopyLink({ copied })),
        ),
      ),
    CompletedCopyLink: ($, { copied }) =>
      $.send(ToastProvider, {
        _tag: 'RequestedAdd',
        toast: copied
          ? { id: 'copied-link', title: 'Copied the link to this page', type: 'success' }
          : { id: 'copied-link', title: 'Couldn’t copy to the clipboard', type: 'error' },
      }),
  },
  view: (h) => {
    const { route, status, phone, folded } = h.props;
    // An app that doesn't exist has no window to pick or pages to list: its page says it's not found.
    const unknown = isUnknownApp(route, h.queries.summary);
    const { trace, deployment, session } = h.queries;
    // A deployment of another app isn't one of this app's, so its name isn't said here either.
    const elsewhere =
      AsyncResult.isSuccess(deployment) && isAppPage(route) && deployment.value.app !== route.params.app;
    const missing = AsyncResult.isSuccess(trace)
      ? trace.value.events.length === 0
      : elsewhere || [trace, deployment, session].some((read) => failureOf(read)?.kind === 'not_found');
    const crumbs: ReadonlyArray<Crumb> = unknown
      ? [
          { label: 'Apps', href: appsHref(hereOf(route)) },
          { label: isAppPage(route) ? route.params.app : 'Not found', mono: true },
        ]
      : crumbsOf(route, missing, leafName(route, h.queries));
    const { deployments } = h.queries;
    const alone =
      AsyncResult.isFailure(deployments) ||
      (AsyncResult.isSuccess(deployments) && lastTwo(deployments.value) === undefined);
    const window = unknown ? undefined : windowOf(route, alone);
    const item = !unknown && isItemRoute(route) ? route : undefined;
    const here = crumbs.at(-1);
    const named = { name: here?.label ?? '', mono: here?.mono === true };
    const held = `crumb:${AppRoute.printPath(route)}:${item === undefined ? '' : itemOf(item).id}`;
    const reading = here?.reading === true;
    const time =
      window === 'picked' && isTimed(route) ? TimePicker(h, { key: 'time', props: { route, phone } }) : null;
    if (phone) {
      const back = crumbs.at(-2);
      // An item's row: only where the breadcrumb is a list and one thing of it (Settings has tabs; a
      // part of the map is a sheet over it).
      const within =
        route._tag !== 'Settings' && route._tag !== 'Map' && crumbs.length > (isAppPage(route) ? 2 : 1);
      return h.div.class('phone-bar').children(
        h.header
          .class('phone-top')
          .children(
            ScopeSwitcher(h, { key: 'scope', props: { route, look: 'phone' } }),
            ReadsNotice(h, { key: 'reads', props: { status } }),
            time,
            IconButton(h, { icon: 'search', label: 'Search' }).on('click', ToolbarMessage.ClickedSearch()),
          ),
        within && back?.href !== undefined
          ? h.div
              .class('phone-sub')
              .onMount(HoldsBoxes({ key: held, reading }))
              .children(
                h.a
                  .class('phone-back')
                  .attr('href', back.href)
                  .children(
                    Icon(h, 'chevron-left'),
                    h.span.children(item === undefined ? back.label : itemOf(item).list.label),
                  ),
                item === undefined
                  ? null
                  : h.div
                      .class('phone-item')
                      .attr('data-reading', reading ? '' : undefined)
                      .style({ width: reading ? `${heldBoxes(held)?.[1]?.[0] ?? 200}px` : undefined })
                      .children(itemSwitcher(h, item, 'phone', named)),
              )
          : null,
      );
    }
    const label = folded ? 'Unfold the sidebar' : 'Fold the sidebar';
    return h.header.class('topbar').children(
      IconButton(h, { icon: 'panel-left', label })
        .attrs({
          title: `${label} (${withMod('B')})`,
          'aria-keyshortcuts': 'Meta+B Control+B',
          'aria-pressed': folded ? 'true' : 'false',
        })
        .on('click', ToolbarMessage.ClickedNavToggle()),
      h.span.class('topbar-sep').attr('aria-hidden', 'true'),
      breadcrumbs(h, crumbs, item === undefined ? null : itemSwitcher(h, item, 'crumb', named), held),
      // The bar's spacer: the notice appears at its right end, in room that was already free.
      ReadsNotice(h, { key: 'reads', props: { status } }),
      time,
      window === undefined || window === 'picked'
        ? null
        : WhyOff(h, {
            key: 'window',
            props: { label: window.label, why: window.why, icon: 'calendar', variant: 'link' },
          }),
      item === undefined && route._tag !== 'Trace'
        ? null
        : Button(h, { icon: 'link', variant: 'link', size: 's' })
            .key('copy-link')
            .attrs({ 'aria-label': 'Copy link', title: 'Copy the link to this page' })
            .on('click', ToolbarMessage.ClickedCopyLink())
            .children(h.span.class('tb-label').children('Copy link')),
      IconButton(h, { icon: 'circle-question-mark', label: 'Help' })
        .key('help')
        .attrs({
          title: 'Help (?)',
          'aria-haspopup': 'dialog',
          'aria-expanded': h.props.help ? 'true' : 'false',
        })
        .on('click', ToolbarMessage.ClickedHelp()),
    );
  },
});

/** The item's switcher; its button stands in for it, not to be pressed yet, until its code arrives. */
const itemSwitcher = <M>(
  h: Html.H<M>,
  route: ItemRoute,
  look: ItemLook,
  named: { readonly name: string; readonly mono: boolean },
) =>
  ItemSwitcher(h, {
    // A new one on another stage or app: the last one's items aren't listed as its own.
    key: isAppPage(route) ? `item:${route.params.app}/${stageOf(route)}` : 'item',
    props: { route, look, ...named },
    fallback: () => {
      const { class: name, label } = switcherTrigger(itemOf(route), look, named);
      return h.button
        .class(name)
        .attrs({ type: 'button', 'aria-label': label, 'aria-disabled': 'true' })
        .children(switcherFace(h, look, named));
    },
  });

interface LeafReads {
  readonly issue: AsyncResult.AsyncResult<{ readonly issue: Issue }, ApiFailure>;
  readonly issues: AsyncResult.AsyncResult<{ readonly issues: ReadonlyArray<Issue> }, ApiFailure>;
  readonly deployment: AsyncResult.AsyncResult<DeploymentRecord, ApiFailure>;
  readonly listed: AsyncResult.AsyncResult<ReadonlyArray<DeploymentRecord>, ApiFailure>;
  readonly rules: AsyncResult.AsyncResult<ReadonlyArray<AlertRule>, ApiFailure>;
  readonly head: AsyncResult.AsyncResult<DeploymentRecord, ApiFailure>;
  readonly base: AsyncResult.AsyncResult<DeploymentRecord, ApiFailure>;
  readonly session: AsyncResult.AsyncResult<SessionResponse, ApiFailure>;
}

/**
 * What the thing the page is about is called, once it or its list is read; undefined where its address says
 * it.
 */
const leafName = (route: AppRoute, reads: LeafReads): LeafName => {
  const read = <A>(
    result: AsyncResult.AsyncResult<A, ApiFailure>,
    name: (value: A) => string,
    listed?: A,
  ): LeafName =>
    AsyncResult.isSuccess(result)
      ? { text: name(result.value) }
      : !AsyncResult.isInitial(result)
        ? undefined
        : listed === undefined
          ? 'reading'
          : { text: name(listed) };
  if (route._tag === 'Issue') {
    const issue = issueListed(reads.issues, route.params.issue, stageOf(route));
    return read(reads.issue, (detail) => issueTitle(detail.issue), issue && { issue });
  }
  if (route._tag === 'Deployment')
    return read(
      reads.deployment,
      deploymentTitle,
      AsyncResult.getOrElse(reads.listed, () => []).find((d) => d.id === route.params.deployment),
    );
  if (route._tag === 'Metrics') {
    const id = openRuleOf(route.search);
    return read(reads.rules, (rules) => rules.find((rule) => rule.id === id)?.name ?? 'Not found');
  }
  if (route._tag === 'Compare' && route.search.head !== undefined && route.search.base !== undefined)
    return read(AsyncResult.all([reads.head, reads.base]), ([head, base]) =>
      [head, base].every((d) => d.app === route.params.app) ? comparisonName(head, base) : 'Compare',
    );
  if (route._tag === 'Session') {
    const { sid } = route.params;
    return route.search.at === undefined
      ? { text: visitorName(sid) }
      : read(reads.session, ({ session }) => visitorName(sid, session.user));
  }
  return undefined;
};

const breadcrumbs = <M, S extends View.Input<M, unknown>>(
  h: Html.H<M>,
  crumbs: ReadonlyArray<Crumb>,
  /** Beside the last of them. */
  switcher: S,
  /** Whose name the last one is, for its width while it's read. */
  held: string,
) =>
  h.nav
    .class('crumbs')
    .attr('aria-label', 'Breadcrumb')
    .children(
      h.ol.children(
        crumbs.map((crumb, i) => {
          const last = i === crumbs.length - 1;
          const name = crumb.mono === true ? 'mono' : '';
          const line = h.li.key(`${i}`);
          return (
            last ? line.onMount(HoldsBoxes({ key: held, reading: crumb.reading === true })) : line
          ).children(
            crumb.href === undefined || last
              ? h.span
                  .class(name)
                  .attr('aria-current', last ? 'page' : undefined)
                  .children(
                    crumb.reading === true
                      ? [
                          Skeleton(h, 'my-1 h-3').style({ width: `${heldBoxes(held)?.[0]?.[0] ?? 160}px` }),
                          h.span.class('sr-only').children(crumb.label),
                        ]
                      : crumb.label,
                  )
              : h.a.class(name).attr('href', crumb.href).children(crumb.label),
            last ? switcher : null,
          );
        }),
      ),
    );
