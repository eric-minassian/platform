/**
 * The console once signed in: the shell with the route's page in it, and what every page shares (the
 * API client and the query cache, toasts, what's queued and what can be undone). It's a chunk of its
 * own, which `../preload.ts` starts on every address but the sign-in page's: signing in doesn't wait
 * for it. Pages load from chunks of their own, the first time each is shown, and bring the reads and
 * writes only they use.
 */
import '../ui/kit.css';
import './shell.css';
import '../styles/shared.css';
import { absurd, Layer, Schema } from 'effect';
import { Component, Query, UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { Toaster } from 'effect/ui/kit';
import { ApiActivity } from '../api/ApiActivity.ts';
import { ConsoleClient } from '../api/ConsoleClient.ts';
import { Kept } from '../api/Kept.ts';
import { PresenceLive } from '../api/presence.ts';
import { ChartFrames, HoldCharts } from '../charts/ChartFrames.ts';
import { AppLayout } from '../features/app/AppLayout.ts';
import { stageOf } from '../links.ts';
import { Navigate } from '../navigate.ts';
import {
  ActivityPage,
  AppsPage,
  ChannelPage,
  CollectionPage,
  ComparePage,
  CostPage,
  DatabasePage,
  DeploymentPage,
  DeploymentsPage,
  EmailPage,
  EventsPage,
  FlagPage,
  FlagsPage,
  IssuePage,
  IssuesPage,
  JobPage,
  JobsPage,
  LogsPage,
  MapPage,
  MetricsPage,
  NotFoundPage,
  OrgPage,
  OrgsPage,
  OverviewPage,
  PlatformPage,
  RealtimePage,
  SessionPage,
  SessionsPage,
  SettingsPage,
  StoragePage,
  StorePage,
  TracePage,
  TrafficPage,
} from '../pages/index.ts';
import { AlertsLive } from '../queries/alerts.ts';
import { AppsLive } from '../queries/apps.ts';
import { ChangesLive } from '../queries/changes.ts';
import { DeploymentsLive } from '../queries/deployments.ts';
import { RefreshLive } from '../queries/refresh.ts';
import { SessionLive } from '../queries/session.ts';
import { SessionsLive } from '../queries/sessions.ts';
import { TraceLive } from '../queries/trace.ts';
import { type AppPageRoute, AppRoute, isAppPage, ShellRoute } from '../routes.ts';
import { PageLoading } from '../ui/PageLoading.ts';
import { Retry } from '../ui/Retry.ts';
import { AppShell } from './AppShell.ts';
import { Remembered } from './stagePages.ts';
import { TellUndo, Toasts, UndoToasts } from './Toasts.ts';
import { PerformUndo } from './undo.ts';
import { Viewport } from './viewport.ts';
import { RereadData, Work } from './Work.ts';

/** What the shell itself reads, for the pages in it as well. */
const ShellReadsLive = Layer.mergeAll(
  SessionLive,
  AppsLive,
  DeploymentsLive,
  ChangesLive,
  AlertsLive,
  SessionsLive,
  TraceLive,
  RefreshLive,
);

/**
 * Built once: the API client over the entry's HTTP client and Router, what its reads are doing, and the query
 * cache, whose polls pause while nobody looks.
 */
const SignedInLive = Layer.mergeAll(ShellReadsLive, PerformUndo.layer, RereadData.layer).pipe(
  Layer.provideMerge(ConsoleClient.layer),
  Layer.provideMerge(ApiActivity.layer),
  Layer.provideMerge(Query.layer().pipe(Layer.provide(PresenceLive))),
  Layer.provideMerge(TellUndo.layer.pipe(Layer.provideMerge(UndoToasts.layer))),
  Layer.provideMerge(Toaster.layer),
  Layer.provideMerge(Navigate.layer),
  Layer.provideMerge(Kept.layer),
  Layer.provideMerge(HoldCharts.layer.pipe(Layer.provideMerge(ChartFrames.layer))),
);

const SignedInMessage = UiSchema.TaggedEnum({
  /** A toast's Undo was pressed, or the toast went: the id it was offered under. */
  ClickedUndo: { id: Schema.String },
  DismissedUndo: { id: Schema.String },
});

/**
 * Each page keyed by its path, so a new path mounts a fresh page and a search change updates it in
 * place. One that's all of the stage is a fresh page there too: what another stage answered, and what
 * was heard or asked on it (a line open, a feed held still), isn't this one's.
 */
const appPage = (h: Html.H<typeof SignedInMessage.Type>, route: AppPageRoute) => {
  const key = AppRoute.printPath(route);
  const staged = `${stageOf(route)}:${key}`;
  const fallback = () => PageLoading(h);
  switch (route._tag) {
    case 'Overview':
      return OverviewPage(h, { key: staged, props: { route }, fallback });
    case 'Issues':
      return IssuesPage(h, { key, props: { route }, fallback });
    case 'Issue':
      return IssuePage(h, { key: staged, props: { route }, fallback });
    case 'Deployments':
      return DeploymentsPage(h, { key, props: { route }, fallback });
    case 'Compare':
      return ComparePage(h, { key, props: { route }, fallback });
    case 'Deployment':
      return DeploymentPage(h, { key, props: { route }, fallback });
    case 'Activity':
      return ActivityPage(h, { key, props: { route }, fallback });
    case 'Logs':
      return LogsPage(h, { key: staged, props: { route }, fallback });
    case 'Trace':
      return TracePage(h, { key: staged, props: { route }, fallback });
    case 'Database':
      return DatabasePage(h, { key: staged, props: { route }, fallback });
    case 'Collection':
      return CollectionPage(h, { key: staged, props: { route }, fallback });
    case 'Storage':
      return StoragePage(h, { key: staged, props: { route }, fallback });
    case 'Store':
      return StorePage(h, { key: staged, props: { route }, fallback });
    case 'Jobs':
      return JobsPage(h, { key: staged, props: { route }, fallback });
    case 'Job':
      return JobPage(h, { key: staged, props: { route }, fallback });
    case 'Email':
      return EmailPage(h, { key: staged, props: { route }, fallback });
    case 'Realtime':
      return RealtimePage(h, { key: staged, props: { route }, fallback });
    case 'Channel':
      return ChannelPage(h, { key: staged, props: { route }, fallback });
    case 'Metrics':
      return MetricsPage(h, { key, props: { route }, fallback });
    case 'Map':
      return MapPage(h, { key: staged, props: { route }, fallback });
    case 'Cost':
      return CostPage(h, { key, props: { route }, fallback });
    case 'Traffic':
      return TrafficPage(h, { key: staged, props: { route }, fallback });
    case 'Events':
      return EventsPage(h, { key: staged, props: { route }, fallback });
    case 'Sessions':
      return SessionsPage(h, { key: staged, props: { route }, fallback });
    case 'Session':
      return SessionPage(h, { key: staged, props: { route }, fallback });
    case 'Flags':
      return FlagsPage(h, { key, props: { route }, fallback });
    case 'Flag':
      return FlagPage(h, { key, props: { route }, fallback });
    case 'Settings':
      return SettingsPage(h, { key, props: { route }, fallback });
    case 'AppNotFound':
      return NotFoundPage(h, { key, props: { route }, fallback });
    default:
      return absurd<never>(route);
  }
};

const shellPage = (h: Html.H<typeof SignedInMessage.Type>, route: ShellRoute) => {
  const fallback = () => PageLoading(h);
  // Every app's pages sit in its layout, kept while you move between them.
  if (isAppPage(route)) {
    return AppLayout(h, {
      key: `app:${route.params.app}`,
      props: { route },
      slots: { page: appPage(h, route) },
    });
  }
  switch (route._tag) {
    case 'Apps':
      return AppsPage(h, { key: 'apps', props: { route }, fallback });
    case 'Orgs':
      return OrgsPage(h, { key: 'orgs', props: { route }, fallback });
    case 'Org':
      return OrgPage(h, { key: AppRoute.printPath(route), props: { route }, fallback });
    case 'Platform':
      return PlatformPage(h, { key: 'platform', props: { route }, fallback });
    case 'NotFound':
      return NotFoundPage(h, { key: AppRoute.printPath(route), props: { route }, fallback });
    default:
      return absurd<never>(route);
  }
};

export const SignedIn = Html.component({
  name: 'SignedIn',
  // `viewport`: the window's breakpoints as the entry mounted the console, for the shell's first frame.
  props: Schema.Struct({ route: ShellRoute, pages: Remembered, viewport: Viewport }),
  model: Schema.Null,
  message: SignedInMessage,
})
  .make({
    init: () => null,
    update: {
      ClickedUndo: ($, { id }) => $.run(TellUndo.make({ what: 'pressed', id })),
      DismissedUndo: ($, { id }) => $.run(TellUndo.make({ what: 'dismissed', id })),
    },
    view: (h) => {
      const { route, pages, viewport } = h.props;
      return Retry(h, {
        key: 'retry',
        view: () =>
          Toasts(
            h,
            Work(h, {
              key: 'work',
              props: { route },
              view: () =>
                AppShell(h, {
                  key: 'shell',
                  props: { route, pages, viewport },
                  slots: { page: shellPage(h, route) },
                }),
            }),
            {
              pressed: (id) => SignedInMessage.ClickedUndo({ id }),
              dismissed: (id) => SignedInMessage.DismissedUndo({ id }),
            },
          ),
      });
    },
  })
  .pipe(Component.provide(SignedInLive));
