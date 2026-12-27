/**
 * Where you are, and the way elsewhere: the app and its stage in one control,
 * at the head of the sidebar (or its rail) and in a phone's bar. It lists the
 * app's stages, then every app by org, with one filter over both. Switching
 * stage keeps the page and its filters; switching app keeps the list you're on
 * (`scopeHref`, `otherAppHref`).
 */
import { type AppSummary, PROD_STAGE, type StageRecord } from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Component, UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { byName, destroyOf } from '#domain/deployments';
import { counted, relTime } from '#domain/format';
import { groupByOrg, isProtected, neverDeployed } from '#domain/status';
import { appsHref, hereOf, otherAppHref, pageHref, scopeHref, stageOf } from '../links.ts';
import { GetAppSummary, ListApps } from '../queries/apps.ts';
import { ListOrgs, OrgsLive } from '../queries/orgs.ts';
import { GetMe } from '../queries/session.ts';
import { AppRoute, isAppPage } from '../routes.ts';
import { AppMark } from '../ui/AppMark.ts';
import { Icon } from '../ui/Icon.ts';
import { SkeletonText, StageDot } from '../ui/parts.ts';
import { Switcher, type SwitcherEntry } from '../ui/Switcher.ts';
import { pageName } from './chrome.ts';
import { isUnknownApp } from './stagePages.ts';

const ScopeMessage = UiSchema.TaggedEnum({ FollowedLink: {} });
export const ScopeEvents = UiSchema.TaggedEnum({ Navigated: {} });

/** Production first, then the previews as the API lists them. */
const stagesOf = (summary: AppSummary | undefined): ReadonlyArray<StageRecord> =>
  (summary?.stages ?? [])
    .filter((stage) => stage.status !== 'destroyed')
    .toSorted((a, b) => Number(b.stage === PROD_STAGE) - Number(a.stage === PROD_STAGE));

/** What a stage is, under its name: that it's going, prod's host, or a preview's and when it last changed. */
const stageNote = (stage: StageRecord, summary: AppSummary | undefined): string =>
  destroyOf(stage)?.text ??
  (stage.currentDeployment === undefined
    ? 'Nothing deployed'
    : stage.stage === PROD_STAGE
      ? (summary?.hosts?.[0] ?? stage.host)
      : `${stage.host} · updated ${relTime(stage.updatedAt)}`);

/** The apps couldn't be read: not “none”. */
const UNREAD = 'Apps not loaded';

export const ScopeSwitcher = Html.component({
  name: 'ScopeSwitcher',
  props: Schema.Struct({
    route: AppRoute,
    /** The sidebar's card, the rail's mark, or a phone's bar, which names the page too. */
    look: Schema.Literals(['sidebar', 'rail', 'phone']),
  }),
  model: Schema.Null,
  message: ScopeMessage,
  events: ScopeEvents,
  queries: {
    apps: { query: ListApps, args: () => ({}) },
    me: { query: GetMe, args: () => ({}) },
    summary: {
      query: GetAppSummary,
      // The last app's stages aren't this one's.
      dropPrevious: true,
      args: ({ props }) => (isAppPage(props.route) ? { app: props.route.params.app } : undefined),
    },
    // Counted where the card is yours rather than an app's: an org without apps is one too.
    orgs: {
      query: ListOrgs,
      args: ({ props: { route }, queries }) =>
        isAppPage(route) && !isUnknownApp(route, queries.summary) ? undefined : {},
    },
  },
})
  .make({
    init: () => null,
    update: ($) => $.emit(ScopeEvents.Navigated()),
    view: (h) => {
      const { route, look } = h.props;
      const here = hereOf(route);
      const apps = AsyncResult.isSuccess(h.queries.apps) ? h.queries.apps.value.toSorted(byName) : [];
      const summary = AsyncResult.isSuccess(h.queries.summary) ? h.queries.summary.value : undefined;
      // An app that doesn't exist reads as no app: the switcher is the platform's.
      const page = isAppPage(route) && !isUnknownApp(route, h.queries.summary) ? route : undefined;
      const app = page?.params.app;
      const stage = page === undefined ? undefined : stageOf(page);
      const locked = isProtected(summary?.app, stage ?? PROD_STAGE);
      const undeployed = summary !== undefined && neverDeployed(summary);

      const stages: ReadonlyArray<SwitcherEntry> =
        app === undefined || stage === undefined
          ? []
          : stagesOf(summary).map((each) => ({
              value: `stage:${each.stage}`,
              label: each.stage,
              href: scopeHref(route, app, StageName.make(each.stage), here),
              group: `${app}’s stages`,
              mono: true,
              mark: each.stage === PROD_STAGE ? 'prod' : 'preview',
              sub: stageNote(each, summary),
              locked: isProtected(summary?.app, each.stage),
              current: each.stage === stage,
            }));
      const others: ReadonlyArray<SwitcherEntry> = groupByOrg(apps).flatMap((group) =>
        group.apps.map((each): SwitcherEntry => {
          const name = AppName.make(each.app.name);
          return {
            value: `app:${name}`,
            label: name,
            href:
              page === undefined
                ? pageHref(name, 'Overview', { time: here.time })
                : otherAppHref(page, name, here),
            group: group.org ?? 'Apps',
            mark: 'app',
            current: name === app,
          };
        }),
      );

      const { orgs } = h.queries;
      const meta =
        app === undefined
          ? AsyncResult.isInitial(h.queries.apps) || AsyncResult.isInitial(orgs)
            ? // As wide as what lands, so a phone's bar, as wide as its words, doesn't move.
              SkeletonText(h, '9 apps · 9 orgs').key('apps')
            : h.span.children(
                AsyncResult.isFailure(h.queries.apps)
                  ? UNREAD
                  : [
                      counted(apps.length, 'app'),
                      ...(AsyncResult.isSuccess(orgs) ? [counted(orgs.value.length, 'org')] : []),
                    ].join(' · '),
              )
          : undeployed
            ? h.span.children('No deployments yet')
            : [
                StageDot(h, stage ?? PROD_STAGE),
                h.span.class('mono').children(stage ?? ''),
                h.span.children(`· ${stage === PROD_STAGE ? 'Production' : 'Preview'}`),
                locked && look !== 'phone' ? Icon(h, 'lock', 's') : null,
              ];
      const mark =
        app === undefined
          ? h.span
              .class('app-mark')
              .attrs({ 'data-size': 'm', 'data-platform': '', 'aria-hidden': 'true' })
              .children(Icon(h, 'box'))
          : AppMark(h, app, 'm');
      // Outside an app it's yours: every app and org you can open.
      const me = AsyncResult.isSuccess(h.queries.me) ? h.queries.me.value.github : undefined;
      // A phone's bar names the page there: "Not found" where the app in the address is none of yours.
      const shown = isAppPage(route) ? 'Not found' : pageName(route);
      const name = app ?? (look === 'phone' ? shown : (me ?? SkeletonText(h, 'octocat')));
      const label =
        app === undefined
          ? 'Switch app'
          : `Switch app and stage: ${app}, ${stage}${locked ? ' (protected)' : ''}`;

      return Switcher(h, {
        props: {
          trigger: {
            class: look === 'phone' ? 'phone-scope' : 'scope',
            label,
            ...(look === 'rail' ? { title: app === undefined ? 'Switch app' : `${app} · ${stage}` } : {}),
          },
          entries: [...stages, ...others],
          find: app === undefined ? 'Find an app' : 'Find an app or stage',
          filtered: true,
          none: app === undefined ? 'No app matches' : 'No app or stage matches',
          waiting: AsyncResult.isInitial(h.queries.apps)
            ? 'Loading apps…'
            : AsyncResult.isFailure(h.queries.apps)
              ? UNREAD
              : 'No apps yet',
          foot: { label: 'All apps', href: appsHref({ time: here.time }), icon: 'layout-grid' },
        },
        slots: {
          face:
            look === 'rail'
              ? mark
              : [
                  mark,
                  h.span
                    .class('scope-text')
                    .children(
                      h.span
                        .class('scope-name')
                        .children(
                          name,
                          look === 'phone' && page !== undefined
                            ? h.span.class('scope-page').children(` / ${pageName(route)}`)
                            : null,
                        ),
                      h.span.class('scope-meta').children(meta),
                    ),
                  Icon(h, 'chevrons-up-down'),
                ],
        },
        onEmit: { Navigated: () => ScopeMessage.FollowedLink() },
      });
    },
  })
  .pipe(Component.provide([OrgsLive]));
