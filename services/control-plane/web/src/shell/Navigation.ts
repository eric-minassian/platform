/**
 * The navigation, on the canvas: the product mark, then inside an app its
 * app and stage pickers and its pages, grouped by what they're for; outside,
 * the platform's own pages. A page about a part of the stage shows only when
 * the stage's live deployment declares it, and the pages a stage had when
 * this browser last saw it show at once, so they don't pop in late.
 */
import { type AppSummary, type MeResponse, stageFeatures } from '@ericminassian/platform-core';
import type { StageName } from '@ericminassian/platform-core/platform-api';
import { Effect, Option, Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { type AppNavTag, listedPages, navTagOf, pagesOf } from '#domain/nav';
import { appsHref, hereOf, orgsHref, pageHref, platformHref, stageOf } from '../links.ts';
import { ListAlertRules } from '../queries/alerts.ts';
import { GetAppSummary, ListApps } from '../queries/apps.ts';
import { GetDeployment } from '../queries/deployments.ts';
import { GetMe } from '../queries/session.ts';
import { AppRoute, type AppPageRoute, isAppPage } from '../routes.ts';
import { Icon, type IconName } from '../ui/Icon.ts';
import { CountBadge } from '../ui/parts.ts';
import { AppPicker, StagePicker } from './Pickers.ts';

const PAGES_KEY = 'platform-console:pages';

const AppNavTagSchema = Schema.Literals([
  'Overview',
  'Deployments',
  'Logs',
  'Traces',
  'Metrics',
  'Errors',
  'Vitals',
  'Alerts',
  'Analytics',
  'Events',
  'Sessions',
  'Flags',
  'Jobs',
  'Email',
  'Realtime',
  'Database',
  'Storage',
  'Secrets',
  'Cost',
  'Settings',
]);
export const Remembered = Schema.Record(Schema.String, Schema.Array(AppNavTagSchema));
const decodeRemembered = Schema.decodeUnknownOption(Schema.fromJsonString(Remembered));

/** The pages each app/stage had when this browser last saw it. Without storage, a first visit's wait. */
export const readRememberedPages = (): Readonly<Record<string, ReadonlyArray<AppNavTag>>> => {
  try {
    return Option.getOrElse(
      decodeRemembered(globalThis.localStorage?.getItem(PAGES_KEY) ?? '{}'),
      () => ({}),
    );
  } catch {
    return {};
  }
};

const RememberPages = Command.make(
  'RememberPages',
  { args: { key: Schema.String, pages: Schema.Array(AppNavTagSchema) } },
  ({ key, pages }) =>
    Effect.sync(() => {
      try {
        const all = readRememberedPages();
        globalThis.localStorage?.setItem(PAGES_KEY, JSON.stringify({ ...all, [key]: pages }));
      } catch {
        // Without storage the pages wait for the manifest, as on a first visit.
      }
    }),
);

export const NavigationMessage = UiSchema.TaggedEnum({
  ClickedLink: {},
  /** The summary or the live deployment answered: the stage's pages may be known now. */
  SettledReads: {},
  FollowedPicker: {},
});

export const NavigationEvents = UiSchema.TaggedEnum({
  /** A link was followed: a phone's sheet closes. */
  Navigated: {},
});

/** The stage's pages, from its live manifest, else what the summary or the list knows, else nothing yet. */
const knownPages = (
  summary: AppSummary | undefined,
  listed: AppSummary | undefined,
  manifestFeatures: ReadonlyArray<string> | undefined,
  stage: string,
): ReadonlyArray<AppNavTag> | undefined => {
  if (manifestFeatures !== undefined) return pagesOf(manifestFeatures as never);
  const features = summary?.features?.[stage] ?? listed?.features?.[stage];
  return features === undefined ? undefined : pagesOf(features);
};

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
      args: ({ props, queries }) => {
        if (!isAppPage(props.route)) return undefined;
        const summary = AsyncResult.isSuccess(queries.summary) ? queries.summary.value : undefined;
        const route = props.route;
        const id = summary?.stages.find((s) => s.stage === stageOf(route))?.currentDeployment;
        return id === undefined ? undefined : { id };
      },
      onChange: () => NavigationMessage.SettledReads(),
    },
    rules: {
      query: ListAlertRules,
      args: ({ props }) =>
        isAppPage(props.route) ? { app: props.route.params.app, stage: stageOf(props.route) } : undefined,
    },
  },
});

/** What the stage's navigation lists, and whether it's known yet. */
const pagesFor = (
  route: AppRoute,
  queries: {
    readonly summary: AsyncResult.AsyncResult<AppSummary, unknown>;
    readonly apps: AsyncResult.AsyncResult<ReadonlyArray<AppSummary>, unknown>;
    readonly live: AsyncResult.AsyncResult<{ readonly manifest?: unknown }, unknown>;
  },
  remembered: Readonly<Record<string, ReadonlyArray<AppNavTag>>>,
): {
  readonly key: string;
  readonly known: ReadonlyArray<AppNavTag> | undefined;
  readonly shown: ReadonlyArray<AppNavTag> | undefined;
} => {
  if (!isAppPage(route)) return { key: '', known: undefined, shown: undefined };
  const app = route.params.app;
  const stage = stageOf(route);
  const key = `${app}/${stage}`;
  const summary = AsyncResult.isSuccess(queries.summary) ? queries.summary.value : undefined;
  const listed = AsyncResult.isSuccess(queries.apps)
    ? queries.apps.value.find((a) => a.app.name === app)
    : undefined;
  const live = AsyncResult.isSuccess(queries.live) ? queries.live.value : undefined;
  const manifest = live?.manifest as Parameters<typeof stageFeatures>[0] | undefined;
  const known = knownPages(
    summary,
    listed,
    manifest === undefined ? undefined : stageFeatures(manifest),
    stage,
  );
  // Nothing is live on the stage: no part's page.
  const nothingLive =
    summary !== undefined && summary.stages.find((s) => s.stage === stage)?.currentDeployment === undefined;
  const failed = AsyncResult.isFailure(queries.summary) && summary === undefined;
  const shown = known ?? (nothingLive ? [] : (remembered[key] ?? (failed ? [] : undefined)));
  return { key, known: known ?? (nothingLive ? [] : undefined), shown };
};

const navLink = (
  h: Html.H<typeof NavigationMessage.Type>,
  options: {
    readonly href: string;
    readonly label: string;
    readonly icon: IconName;
    readonly current: boolean;
    readonly folded: boolean;
    readonly badge?: number | undefined;
    readonly arriving?: boolean | undefined;
  },
) =>
  h.a
    .key(options.label)
    .class('nav-item', options.arriving && 'nav-arriving')
    .attrs({
      href: options.href,
      'aria-current': options.current ? 'page' : undefined,
      // Folded, the name is the link's tooltip.
      title: options.folded ? options.label : undefined,
    })
    .on('click', NavigationMessage.ClickedLink())
    .children(
      Icon(h, options.icon),
      h.span.class('nav-label').children(options.label),
      options.badge !== undefined && options.badge > 0 ? CountBadge(h, options.badge, 'firing') : null,
    );

export const Navigation = NavigationDef.make({
  init: ($) => ({ remembered: $.props.initialPages }),
  update: {
    ClickedLink: ($) => $.emit(NavigationEvents.Navigated()),
    FollowedPicker: ($) => $.emit(NavigationEvents.Navigated()),
    // Once the stage's pages are known, this browser remembers them for the next visit.
    SettledReads: ($) => {
      const { key, known } = pagesFor($.props.route, $.queries, $.model.remembered);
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
    return h.nav
      .class('nav')
      .attr('aria-label', 'Navigation')
      .children(
        h.div.class('nav-top').children(
          h.a
            .class('nav-brand')
            .attrs({ href: appsHref(here), 'aria-label': 'Platform, all apps' })
            .on('click', NavigationMessage.ClickedLink())
            .children(Icon(h, 'mark'), h.span('Platform')),
        ),
        isAppPage(route)
          ? h.div.class('nav-scope').children(
              AppPicker(h, {
                key: 'app-picker',
                props: { route },
                onEmit: { Navigated: () => NavigationMessage.FollowedPicker() },
              }),
              StagePicker(h, {
                key: 'stage-picker',
                props: { route },
                onEmit: { Navigated: () => NavigationMessage.FollowedPicker() },
              }),
            )
          : null,
        h.div
          .class('nav-list')
          .children(
            isAppPage(route)
              ? appNav(h, route, folded, pagesFor(route, h.queries, model.remembered).shown, h.queries.rules)
              : platformNav(h, route, folded, me),
          ),
      );
  },
});

const appNav = (
  h: Html.H<typeof NavigationMessage.Type>,
  route: AppPageRoute,
  folded: boolean,
  shown: ReadonlyArray<AppNavTag> | undefined,
  rules: AsyncResult.AsyncResult<ReadonlyArray<{ readonly stage: string; readonly state: string }>, unknown>,
) => {
  const app = route.params.app;
  const stage: StageName = stageOf(route);
  const here = hereOf(route);
  const current = navTagOf(route._tag);
  const firing = AsyncResult.isSuccess(rules)
    ? rules.value.filter((r) => r.stage === stage && r.state === 'alarm').length
    : 0;
  return listedPages(shown, current).map((group) =>
    h.section
      .key(group.label ?? 'top')
      .class('nav-group')
      .attr('aria-label', group.label)
      .children(
        group.label === undefined ? null : h.h2.class('nav-group-label').children(group.label),
        group.items.map((item) =>
          navLink(h, {
            href: pageHref(app, item.tag, here),
            label: item.label,
            icon: item.icon,
            current: item.tag === current,
            folded,
            badge: item.tag === 'Alerts' ? firing : undefined,
          }),
        ),
      ),
  );
};

const platformNav = (
  h: Html.H<typeof NavigationMessage.Type>,
  route: AppRoute,
  folded: boolean,
  me: MeResponse | undefined,
) => {
  const here = hereOf(route);
  return h.section.class('nav-group').children(
    navLink(h, {
      href: appsHref(here),
      label: 'Apps',
      icon: 'grid-view',
      current: route._tag === 'Apps',
      folded,
    }),
    navLink(h, {
      href: orgsHref(here),
      label: 'Orgs',
      icon: 'group',
      current: route._tag === 'Orgs' || route._tag === 'Org',
      folded,
    }),
    me?.role === 'admin'
      ? navLink(h, {
          href: platformHref(here),
          label: 'Platform',
          icon: 'security',
          current: route._tag === 'Platform',
          folded,
          arriving: true,
        })
      : null,
  );
};
