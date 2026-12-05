/**
 * The console's root: the route in the Model (every navigation is a message),
 * the providers everything below shares (preferences, toasts, the API client
 * and the query cache), and the page for the route inside the shell. Pages
 * load from chunks of their own, the first time each is shown.
 */
import { absurd, Layer, Schema } from 'effect';
import { Component, Head, Query, Router, UiSchema } from 'effect/ui';
import { Html, HtmlHead } from 'effect/ui/html';
import { Toaster } from 'effect/ui/kit';
import { Prefs } from '#domain/prefs';
import { ApiActivity } from './api/ApiActivity.ts';
import { ConsoleClient } from './api/ConsoleClient.ts';
import { PresenceLive } from './api/presence.ts';
import { ChartFrames } from './charts/ChartFrames.ts';
import { AppLayout } from './features/app/AppLayout.ts';
import {
  AlertsPage,
  AnalyticsPage,
  AppsPage,
  CostPage,
  DatabasePage,
  DeploymentPage,
  DeploymentsPage,
  EmailPage,
  ErrorsPage,
  EventsPage,
  FlagPage,
  FlagsPage,
  JobsPage,
  LoginPage,
  LogsPage,
  MetricsPage,
  NotFoundPage,
  OrgPage,
  OrgsPage,
  OverviewPage,
  PlatformPage,
  RealtimePage,
  SecretsPage,
  SessionPage,
  SessionsPage,
  SettingsPage,
  StoragePage,
  TracePage,
  TracesPage,
  VitalsPage,
} from './pages/index.ts';
import { QueriesLive } from './queries/index.ts';
import { AppRoute, type AppPageRoute, isAppPage, type ShellRoute } from './routes.ts';
import { AppShell } from './shell/AppShell.ts';
import { ConsoleProvider } from './shell/ConsoleProvider.ts';
import { Remembered } from './shell/stagePages.ts';
import { PressUndo, ToastActions, Toasts } from './shell/Toasts.ts';
import { Viewport } from './shell/viewport.ts';
import { PageLoading } from './ui/PageLoading.ts';

export const AppMessage = UiSchema.TaggedEnum({
  ChangedRoute: { route: AppRoute },
  /** A toast's Undo was pressed: its id, without `undo:`. */
  ClickedUndo: { id: Schema.String },
});

/**
 * The app's domain Layers, built once with the root: the API client over the entry's HTTP client
 * and Router, what its reads are doing, and the query cache, whose polls pause while nobody looks.
 */
const RootLive = QueriesLive.pipe(
  Layer.provideMerge(ConsoleClient.layer),
  Layer.provideMerge(ApiActivity.layer),
  Layer.provideMerge(Query.layer().pipe(Layer.provide(PresenceLive))),
  Layer.provideMerge(Toaster.layer),
  Layer.provideMerge(PressUndo.layer.pipe(Layer.provideMerge(ToastActions.layer))),
  Layer.provideMerge(ChartFrames.layer),
);

/** Each page keyed by its path, so a new path mounts a fresh page and a search change updates it in place. */
const appPage = (h: Html.H<typeof AppMessage.Type>, route: AppPageRoute) => {
  const key = AppRoute.printPath(route);
  const fallback = () => PageLoading(h);
  switch (route._tag) {
    case 'Overview':
      return OverviewPage(h, { key, props: { route }, fallback });
    case 'Logs':
      return LogsPage(h, { key, props: { route }, fallback });
    case 'Deployments':
      return DeploymentsPage(h, { key, props: { route }, fallback });
    case 'Deployment':
      return DeploymentPage(h, { key, props: { route }, fallback });
    case 'Traces':
      return TracesPage(h, { key, props: { route }, fallback });
    case 'Trace':
      return TracePage(h, { key, props: { route }, fallback });
    case 'Metrics':
      return MetricsPage(h, { key, props: { route }, fallback });
    case 'Errors':
      return ErrorsPage(h, { key, props: { route }, fallback });
    case 'Alerts':
      return AlertsPage(h, { key, props: { route }, fallback });
    case 'Vitals':
      return VitalsPage(h, { key, props: { route }, fallback });
    case 'Analytics':
      return AnalyticsPage(h, { key, props: { route }, fallback });
    case 'Events':
      return EventsPage(h, { key, props: { route }, fallback });
    case 'Sessions':
      return SessionsPage(h, { key, props: { route }, fallback });
    case 'Session':
      return SessionPage(h, { key, props: { route }, fallback });
    case 'Flags':
      return FlagsPage(h, { key, props: { route }, fallback });
    case 'Flag':
      return FlagPage(h, { key, props: { route }, fallback });
    case 'Jobs':
      return JobsPage(h, { key, props: { route }, fallback });
    case 'Email':
      return EmailPage(h, { key, props: { route }, fallback });
    case 'Realtime':
      return RealtimePage(h, { key, props: { route }, fallback });
    case 'Database':
      return DatabasePage(h, { key, props: { route }, fallback });
    case 'Storage':
      return StoragePage(h, { key, props: { route }, fallback });
    case 'Secrets':
      return SecretsPage(h, { key, props: { route }, fallback });
    case 'Cost':
      return CostPage(h, { key, props: { route }, fallback });
    case 'Settings':
      return SettingsPage(h, { key, props: { route }, fallback });
    case 'AppNotFound':
      return NotFoundPage(h, { key, props: { route }, fallback });
    default:
      return absurd<never>(route);
  }
};

const shellPage = (h: Html.H<typeof AppMessage.Type>, route: ShellRoute) => {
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

export const App = Html.component({
  name: 'App',
  // The root's route arrives as a seed; each later one comes from the Router subscription.
  // `viewport`: the window's breakpoints as the entry mounted the console, for the shell's first frame.
  props: Schema.Struct({ route: AppRoute, prefs: Prefs, pages: Remembered, viewport: Viewport }),
  model: Schema.Struct({ route: AppRoute }),
  message: AppMessage,
})
  .make({
    init: ($) => ({ route: $.props.route }),
    update: {
      ChangedRoute: ($, { route }) => $.evolve({ route }),
      ClickedUndo: ($, { id }) => $.run(PressUndo.make({ id })),
    },
    subscriptions: ({ model }) => [
      Router.subscription(AppRoute, model.route, (route) => AppMessage.ChangedRoute({ route })),
    ],
    head: () => [
      Head.titleTemplate((title) => (title === 'Platform' ? title : `${title} · Platform`)),
      HtmlHead.lang('en'),
    ],
    view: (h, { route }) =>
      ConsoleProvider(h, {
        props: { initialPrefs: h.props.prefs },
        view: () =>
          route._tag === 'Login'
            ? LoginPage(h, { key: 'login', props: { route }, fallback: () => PageLoading(h) })
            : Toasts(
                h,
                AppShell(h, {
                  key: 'shell',
                  props: { route, pages: h.props.pages, viewport: h.props.viewport },
                  slots: { page: shellPage(h, route) },
                }),
                (id) => AppMessage.ClickedUndo({ id }),
              ),
      }),
  })
  .pipe(Component.provide(RootLive));
